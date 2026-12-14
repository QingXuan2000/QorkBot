use std::collections::BTreeMap;

type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Debug, PartialEq, Eq)]
enum Token {
    Number(i64),
    Name(String),
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    Increment,
    Decrement,
    Equal,
    EqualEqual,
    NotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
    Bang,
    Tilde,
    LeftParen,
    RightParen,
}

fn tokenize(source: &str) -> Result<Vec<Token>> {
    let bytes = source.as_bytes();
    let mut tokens = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte.is_ascii_whitespace() {
            index += 1;
            continue;
        }
        let pair = bytes.get(index..index + 2);
        let paired = match pair {
            Some(b"++") => Some(Token::Increment),
            Some(b"--") => Some(Token::Decrement),
            Some(b"==") => Some(Token::EqualEqual),
            Some(b"!=") => Some(Token::NotEqual),
            Some(b"<=") => Some(Token::LessEqual),
            Some(b">=") => Some(Token::GreaterEqual),
            _ => None,
        };
        if let Some(token) = paired {
            tokens.push(token);
            index += 2;
            continue;
        }
        match byte {
            b'+' => tokens.push(Token::Plus),
            b'-' => tokens.push(Token::Minus),
            b'*' => tokens.push(Token::Star),
            b'/' => tokens.push(Token::Slash),
            b'%' => tokens.push(Token::Percent),
            b'=' => tokens.push(Token::Equal),
            b'<' => tokens.push(Token::Less),
            b'>' => tokens.push(Token::Greater),
            b'!' => tokens.push(Token::Bang),
            b'~' => tokens.push(Token::Tilde),
            b'(' => tokens.push(Token::LeftParen),
            b')' => tokens.push(Token::RightParen),
            b'0'..=b'9' => {
                let start = index;
                index += 1;
                while index < bytes.len() && bytes[index].is_ascii_alphanumeric() {
                    index += 1;
                }
                let raw = std::str::from_utf8(&bytes[start..index])
                    .map_err(|_| "bash_unsupported_syntax")?;
                let value =
                    if let Some(hex) = raw.strip_prefix("0x").or_else(|| raw.strip_prefix("0X")) {
                        i64::from_str_radix(hex, 16).map_err(|_| "bash_unsupported_syntax")?
                    } else if raw.len() > 1 && raw.starts_with('0') {
                        i64::from_str_radix(&raw[1..], 8).map_err(|_| "bash_unsupported_syntax")?
                    } else {
                        raw.parse().map_err(|_| "bash_unsupported_syntax")?
                    };
                tokens.push(Token::Number(value));
                continue;
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                let start = index;
                index += 1;
                while index < bytes.len()
                    && (bytes[index].is_ascii_alphanumeric() || bytes[index] == b'_')
                {
                    index += 1;
                }
                let name = std::str::from_utf8(&bytes[start..index])
                    .map_err(|_| "bash_unsupported_syntax")?;
                tokens.push(Token::Name(name.to_owned()));
                continue;
            }
            _ => return Err("bash_unsupported_syntax"),
        }
        index += 1;
    }
    if tokens.len() > 4096 {
        return Err("bash_resource_limit");
    }
    Ok(tokens)
}

/// Evaluates integer arithmetic used by Bash expansions and arithmetic commands.
/// Supports variable assignment, comparisons, increment/decrement, and checked integer math.
pub fn evaluate_with_options(
    source: &str,
    variables: &mut BTreeMap<String, String>,
    nounset: bool,
) -> Result<i64> {
    let tokens = tokenize(source)?;
    if tokens.is_empty() {
        return Err("bash_unsupported_syntax");
    }
    let mut parser = Parser {
        tokens: &tokens,
        index: 0,
        variables,
        nesting: 0,
        nounset,
    };
    let value = parser.assignment()?;
    if parser.index != tokens.len() {
        return Err("bash_unsupported_syntax");
    }
    Ok(value)
}

struct Parser<'a> {
    tokens: &'a [Token],
    index: usize,
    variables: &'a mut BTreeMap<String, String>,
    nesting: usize,
    nounset: bool,
}

impl Parser<'_> {
    fn assignment(&mut self) -> Result<i64> {
        if let (Some(Token::Name(name)), Some(Token::Equal)) =
            (self.tokens.get(self.index), self.tokens.get(self.index + 1))
        {
            let name = name.clone();
            self.index += 2;
            let value = self.assignment()?;
            self.variables.insert(name, value.to_string());
            return Ok(value);
        }
        self.comparison()
    }

    fn comparison(&mut self) -> Result<i64> {
        let mut value = self.additive()?;
        loop {
            let op = match self.tokens.get(self.index) {
                Some(Token::EqualEqual) => 0,
                Some(Token::NotEqual) => 1,
                Some(Token::Less) => 2,
                Some(Token::LessEqual) => 3,
                Some(Token::Greater) => 4,
                Some(Token::GreaterEqual) => 5,
                _ => return Ok(value),
            };
            self.index += 1;
            let right = self.additive()?;
            value = i64::from(match op {
                0 => value == right,
                1 => value != right,
                2 => value < right,
                3 => value <= right,
                4 => value > right,
                _ => value >= right,
            });
        }
    }

    fn additive(&mut self) -> Result<i64> {
        let mut value = self.multiplicative()?;
        loop {
            let result = match self.tokens.get(self.index) {
                Some(Token::Plus) => value
                    .checked_add(self.next_multiplicative()?)
                    .ok_or("bash_resource_limit")?,
                Some(Token::Minus) => value
                    .checked_sub(self.next_multiplicative()?)
                    .ok_or("bash_resource_limit")?,
                _ => return Ok(value),
            };
            value = result;
        }
    }

    fn next_multiplicative(&mut self) -> Result<i64> {
        self.index += 1;
        self.multiplicative()
    }

    fn multiplicative(&mut self) -> Result<i64> {
        let mut value = self.unary()?;
        loop {
            let result = match self.tokens.get(self.index) {
                Some(Token::Star) => value
                    .checked_mul(self.next_unary()?)
                    .ok_or("bash_resource_limit")?,
                Some(Token::Slash) => {
                    let divisor = self.next_unary()?;
                    value.checked_div(divisor).ok_or("bash_arithmetic_error")?
                }
                Some(Token::Percent) => {
                    let divisor = self.next_unary()?;
                    value.checked_rem(divisor).ok_or("bash_arithmetic_error")?
                }
                _ => return Ok(value),
            };
            value = result;
        }
    }

    fn next_unary(&mut self) -> Result<i64> {
        self.index += 1;
        self.unary()
    }

    fn unary(&mut self) -> Result<i64> {
        match self.tokens.get(self.index) {
            Some(Token::Plus) => {
                self.index += 1;
                self.unary()
            }
            Some(Token::Minus) => {
                self.index += 1;
                self.unary()?.checked_neg().ok_or("bash_resource_limit")
            }
            Some(Token::Bang) => {
                self.index += 1;
                Ok(i64::from(self.unary()? == 0))
            }
            Some(Token::Tilde) => {
                self.index += 1;
                Ok(!self.unary()?)
            }
            Some(Token::Increment | Token::Decrement) => {
                let increment = self.tokens.get(self.index) == Some(&Token::Increment);
                self.index += 1;
                let Some(Token::Name(name)) = self.tokens.get(self.index) else {
                    return Err("bash_unsupported_syntax");
                };
                let name = name.clone();
                self.index += 1;
                let old = self.variable(&name)?;
                let new = if increment {
                    old.checked_add(1)
                } else {
                    old.checked_sub(1)
                }
                .ok_or("bash_resource_limit")?;
                self.variables.insert(name, new.to_string());
                Ok(new)
            }
            _ => self.primary(),
        }
    }

    fn primary(&mut self) -> Result<i64> {
        let token = self
            .tokens
            .get(self.index)
            .ok_or("bash_unsupported_syntax")?
            .clone();
        self.index += 1;
        match token {
            Token::Number(value) => Ok(value),
            Token::Name(name) => {
                let old = self.variable(&name)?;
                match self.tokens.get(self.index) {
                    Some(Token::Increment | Token::Decrement) => {
                        let increment = self.tokens.get(self.index) == Some(&Token::Increment);
                        self.index += 1;
                        let new = if increment {
                            old.checked_add(1)
                        } else {
                            old.checked_sub(1)
                        }
                        .ok_or("bash_resource_limit")?;
                        self.variables.insert(name, new.to_string());
                        Ok(old)
                    }
                    _ => Ok(old),
                }
            }
            Token::LeftParen => {
                if self.nesting >= 64 {
                    return Err("bash_resource_limit");
                }
                self.nesting += 1;
                let value = self.assignment();
                let closed = self.tokens.get(self.index) == Some(&Token::RightParen);
                self.nesting -= 1;
                let value = value?;
                if !closed {
                    return Err("bash_unsupported_syntax");
                }
                self.index += 1;
                Ok(value)
            }
            _ => Err("bash_unsupported_syntax"),
        }
    }

    fn variable(&self, name: &str) -> Result<i64> {
        match self.variables.get(name) {
            None if self.nounset => Err("bash_unbound_variable"),
            None => Ok(0),
            Some(value) if value.is_empty() => Ok(0),
            Some(value) => value.parse().map_err(|_| "bash_unsupported_syntax"),
        }
    }
}
