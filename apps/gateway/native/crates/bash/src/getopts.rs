// Adapted from OMP crates/shell/src/bash/vm/builtins/getopts.rs.
// The scanner is kept independent of OMP's Ctx/VM and operates on QorkBot's shell state.
#[derive(Clone, Default)]
pub struct Cursor {
    last_optind: Option<String>,
    next: Option<(usize, usize)>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum Found {
    End,
    Opt(u8, Option<String>),
    Invalid(u8),
    Missing(u8),
}

/// Scan one Bash option from OPTIND and preserve the offset within clustered options.
/// This follows OMP's sh_getopt state machine while using UTF-8 shell arguments.
pub fn scan(
    spec: &str,
    operands: &[String],
    current: Option<&str>,
    cursor: &mut Cursor,
) -> (Found, String) {
    let current = current.unwrap_or("1").to_owned();
    let value = atoi(&current);
    let (mut optind, mut next) = if cursor.last_optind.as_deref() == Some(&current) {
        (value, cursor.next)
    } else if value <= 1 {
        (0, None)
    } else {
        (value, None)
    };
    let found = scan_next(spec, operands, &mut optind, &mut next);
    let shown = optind.to_string();
    cursor.last_optind = Some(shown.clone());
    cursor.next = next;
    (found, shown)
}

fn scan_next(
    spec: &str,
    operands: &[String],
    optind: &mut i64,
    next: &mut Option<(usize, usize)>,
) -> Found {
    let argc = operands.len() as i64 + 1;
    if *optind >= argc || *optind < 0 {
        *optind = argc;
        return Found::End;
    }
    if *optind == 0 {
        *optind = 1;
        *next = None;
    }

    let inside = next.filter(|&(cur, ci)| {
        cur.checked_sub(1)
            .and_then(|index| operands.get(index))
            .is_some_and(|word| ci < word.len())
    });
    let (cur, ci) = if let Some(position) = inside {
        position
    } else {
        let Some(word) = operands.get((*optind - 1) as usize) else {
            return Found::End;
        };
        if word == "--" {
            *optind += 1;
            return Found::End;
        }
        if !word.starts_with('-') || word == "-" {
            return Found::End;
        }
        (*optind as usize, 1)
    };
    let word = &operands[cur - 1];
    let bytes = word.as_bytes();
    let Some(&letter) = bytes.get(ci) else {
        return Found::End;
    };
    if !letter.is_ascii() {
        *next = None;
        return Found::Invalid(letter);
    }
    let rest = ci + 1;
    if rest >= bytes.len() {
        *optind += 1;
        *next = None;
    } else {
        *next = Some((cur, rest));
    }

    let spec = spec.as_bytes();
    let Some(at) = spec
        .iter()
        .position(|&option| option == letter)
        .filter(|_| letter != b':')
    else {
        return Found::Invalid(letter);
    };
    if spec.get(at + 1) != Some(&b':') {
        return Found::Opt(letter, None);
    }
    let argument = if next.is_some() {
        *optind += 1;
        Some(word[rest..].to_owned())
    } else if *optind == argc {
        *next = None;
        return Found::Missing(letter);
    } else {
        let argument = operands[*optind as usize - 1].clone();
        *optind += 1;
        Some(argument)
    };
    *next = None;
    Found::Opt(letter, argument)
}

// Matches OMP's C atoi behavior for OPTIND, including stopping at non-digits.
fn atoi(value: &str) -> i64 {
    let value = value.trim_start();
    let (negative, digits) = match value.as_bytes().first() {
        Some(b'-') => (true, &value[1..]),
        Some(b'+') => (false, &value[1..]),
        _ => (false, value),
    };
    let mut result = 0i64;
    for byte in digits.bytes().take_while(u8::is_ascii_digit) {
        result = result.wrapping_mul(10).wrapping_add(i64::from(byte - b'0'));
    }
    if negative {
        result.wrapping_neg()
    } else {
        result
    }
}
