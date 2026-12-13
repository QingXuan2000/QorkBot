// Directly extracted from OMP crates/shell/src/bash/vm/builtins/printf.rs
// at 18eece4314290ecd302b71734673f91027b47c63. Kept std-only so it can be
// reused without importing OMP's VM, locale, or process runtime.

fn digits_at(s: &[u8]) -> usize {
    s.iter().take_while(|byte| byte.is_ascii_digit()).count()
}

fn c_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r')
}

/// Parse a C `strtod` prefix: value, bytes consumed, and range error.
pub(crate) fn strtod(arg: &[u8]) -> (f64, usize, bool) {
    let mut at = 0;
    while at < arg.len() && c_space(arg[at]) {
        at += 1;
    }
    let mut neg = false;
    if let Some(&sign @ (b'+' | b'-')) = arg.get(at) {
        neg = sign == b'-';
        at += 1;
    }
    let body = &arg[at..];
    let signed = |value: f64| if neg { -value } else { value };
    let starts = |word: &[u8]| body.len() >= word.len() && body[..word.len()].eq_ignore_ascii_case(word);
    if starts(b"inf") {
        let len = if starts(b"infinity") { 8 } else { 3 };
        return (signed(f64::INFINITY), at + len, false);
    }
    if starts(b"nan") {
        let close = body
            .get(4..)
            .filter(|_| body[3] == b'(')
            .and_then(|rest| rest.iter().position(|&byte| byte == b')'))
            .filter(|&close| body[4..4 + close].iter().all(|&byte| byte.is_ascii_alphanumeric() || byte == b'_'));
        let len = close.map_or(3, |close| 5 + close);
        return (signed(f64::NAN), at + len, false);
    }
    if body.len() > 2
        && body[0] == b'0'
        && matches!(body[1], b'x' | b'X')
        && (body[2].is_ascii_hexdigit() || (body[2] == b'.' && body.get(3).is_some_and(u8::is_ascii_hexdigit)))
    {
        let (value, len) = hex_float(&body[2..]);
        let erange = value.is_infinite() || value.is_subnormal();
        return (signed(value), at + 2 + len, erange);
    }
    let mut end = digits_at(body);
    let mut ndigits = end;
    if body.get(end) == Some(&b'.') {
        let frac = digits_at(&body[end + 1..]);
        ndigits += frac;
        end += 1 + frac;
    }
    if ndigits == 0 {
        return (0.0, 0, false);
    }
    if matches!(body.get(end), Some(b'e' | b'E')) {
        let mut exp_at = end + 1;
        if matches!(body.get(exp_at), Some(b'+' | b'-')) {
            exp_at += 1;
        }
        let exp_digits = digits_at(&body[exp_at..]);
        if exp_digits > 0 {
            end = exp_at + exp_digits;
        }
    }
    let text = &body[..end];
    let value = std::str::from_utf8(text).ok().and_then(|text| text.parse::<f64>().ok()).unwrap_or(0.0);
    let mantissa_nonzero = text.iter().take_while(|&&byte| !matches!(byte, b'e' | b'E')).any(|&byte| matches!(byte, b'1'..=b'9'));
    let erange = value.is_infinite() || value.is_subnormal() || (value == 0.0 && mantissa_nonzero);
    (signed(value), at + end, erange)
}

fn hex_float(text: &[u8]) -> (f64, usize) {
    let mut mant: u64 = 0;
    let mut exp: i64 = 0;
    let mut at = 0;
    let mut seen_point = false;
    while let Some(&byte) = text.get(at) {
        if byte == b'.' && !seen_point {
            seen_point = true;
            at += 1;
            continue;
        }
        let Some(digit) = char::from(byte).to_digit(16) else { break };
        if mant >> 60 == 0 {
            mant = mant * 16 + u64::from(digit);
            if seen_point { exp -= 4; }
        } else if !seen_point {
            exp += 4;
        }
        at += 1;
    }
    if matches!(text.get(at), Some(b'p' | b'P')) {
        let mut exp_at = at + 1;
        let neg = text.get(exp_at) == Some(&b'-');
        if matches!(text.get(exp_at), Some(b'+' | b'-')) { exp_at += 1; }
        let count = digits_at(&text[exp_at..]);
        if count > 0 {
            let mut written: i64 = 0;
            for &byte in &text[exp_at..exp_at + count] {
                written = written.saturating_mul(10).saturating_add(i64::from(byte - b'0'));
            }
            exp = exp.saturating_add(if neg { -written } else { written });
            at = exp_at + count;
        }
    }
    let mut value = mant as f64;
    let mut left = exp.clamp(-3000, 3000) as i32;
    while left > 0 {
        let step = left.min(1000);
        value *= 2f64.powi(step);
        left -= step;
    }
    while left < 0 {
        let step = left.max(-1000);
        value *= 2f64.powi(step);
        left -= step;
    }
    (value, at)
}

/// C `%e %f %g %a` formatting for a non-negative value; the caller applies sign.
pub(crate) fn format(value: f64, conversion: u8, alternate: bool, precision: Option<usize>) -> String {
    let upper = conversion.is_ascii_uppercase();
    let result = if value.is_nan() {
        "nan".to_owned()
    } else if value.is_infinite() {
        "inf".to_owned()
    } else {
        match conversion.to_ascii_lowercase() {
            b'f' => {
                let precision = precision.unwrap_or(6);
                let mut result = format!("{value:.precision$}");
                if alternate && precision == 0 { result.push('.'); }
                result
            }
            b'e' => exp(value, precision.unwrap_or(6), alternate),
            b'g' => {
                let precision = match precision { Some(0) => 1, Some(p) => p, None => 6 };
                let exponent = if value == 0.0 { 0 } else { exp_of(value, precision) };
                let result = if exponent < -4 || exponent >= precision as i32 {
                    exp(value, precision - 1, alternate)
                } else {
                    let fractional = (precision as i32 - 1 - exponent).max(0) as usize;
                    let mut result = format!("{value:.fractional$}");
                    if alternate && fractional == 0 { result.push('.'); }
                    result
                };
                if alternate { result } else { strip_zeros(&result) }
            }
            _ => hex_float_text(value, precision, alternate),
        }
    };
    if upper { result.to_ascii_uppercase() } else { result }
}

fn exp_of(value: f64, precision: usize) -> i32 {
    let result = format!("{value:.prec$e}", prec = precision.saturating_sub(1));
    result.split_once('e').and_then(|(_, exponent)| exponent.parse().ok()).unwrap_or(0)
}

fn exp(value: f64, precision: usize, alternate: bool) -> String {
    let formatted = format!("{value:.precision$e}");
    let (mantissa, exponent) = formatted.split_once('e').unwrap_or((&formatted, "0"));
    let exponent: i32 = exponent.parse().unwrap_or(0);
    let mut result = String::from(mantissa);
    if alternate && precision == 0 { result.push('.'); }
    result.push('e');
    result.push(if exponent < 0 { '-' } else { '+' });
    let exponent = exponent.unsigned_abs();
    if exponent < 10 { result.push('0'); }
    result.push_str(&exponent.to_string());
    result
}

fn strip_zeros(value: &str) -> String {
    let (mantissa, exponent) = value.find('e').map_or((value, ""), |index| value.split_at(index));
    let mantissa = if mantissa.contains('.') { mantissa.trim_end_matches('0').trim_end_matches('.') } else { mantissa };
    format!("{mantissa}{exponent}")
}

fn hex_float_text(value: f64, precision: Option<usize>, alternate: bool) -> String {
    if value == 0.0 {
        let fraction = precision.map_or_else(String::new, |precision| "0".repeat(precision));
        let point = if fraction.is_empty() && !alternate { "" } else { "." };
        return format!("0x0{point}{fraction}p+0");
    }
    let bits = value.to_bits();
    let raw_exp = ((bits >> 52) & 0x7ff) as i32;
    let stored = bits & ((1u64 << 52) - 1);
    let (fraction, mut exponent) = if raw_exp == 0 {
        let shift = stored.leading_zeros() as i32 - 11;
        ((stored << shift) & ((1u64 << 52) - 1), -1022 - shift)
    } else {
        (stored, raw_exp - 1023)
    };
    // Linux GNU Bash/glibc prints the hexadecimal significand in [8, 16),
    // whereas OMP's formatter uses [1, 2). Shift the fraction by three bits
    // to match the GNU Bash compatibility target while retaining OMP rounding.
    let mut leading = 8 + (fraction >> 49);
    let fraction = (fraction & ((1u64 << 49) - 1)) << 3;
    let digits = match precision {
        Some(p) if p < 13 => {
            let drop = 52 - 4 * p as u32;
            let kept = fraction >> drop;
            let rest = fraction & ((1u64 << drop) - 1);
            let half = 1u64 << (drop - 1);
            let mut kept = kept;
            if rest > half || (rest == half && kept & 1 == 1) { kept += 1; }
            if p == 0 {
                leading += kept;
                String::new()
            } else if kept >> (4 * p) != 0 {
                leading += 1;
                let low = kept & ((1u64 << (4 * p)) - 1);
                format!("{low:0p$x}")
            } else {
                format!("{kept:0p$x}")
            }
        }
        Some(p) => {
            let mut result = format!("{fraction:013x}");
            result.push_str(&"0".repeat(p - 13));
            result
        }
        None => format!("{fraction:013x}").trim_end_matches('0').to_owned(),
    };
    if leading == 16 { leading = 8; exponent += 1; }
    let point = if digits.is_empty() && !alternate { "" } else { "." };
    let exponent = exponent - 3;
    format!("0x{leading:x}{point}{digits}p{}{}", if exponent < 0 { '-' } else { '+' }, exponent.unsigned_abs())
}
