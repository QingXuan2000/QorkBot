// Adapted from oh-my-pi `crates/shell/src/bash/vm/builtins/dir.rs`
// (`symbolic_mode`, commit 67e3ac158b31c811b126d7e0e201ce62c60001b7).

pub(crate) fn execute(args: &[&str], current: u32) -> Result<(u32, Option<String>), (u8, String)> {
    let mut print_replayable = false;
    let mut symbolic = false;
    let mut index = 0;
    let mut scan_options = true;
    while let Some(argument) = args.get(index) {
        if scan_options && *argument == "--" {
            scan_options = false;
            index += 1;
            continue;
        }
        if scan_options && argument.starts_with('-') && argument.len() > 1 {
            for option in argument[1..].chars() {
                match option {
                    'p' => print_replayable = true,
                    'S' => symbolic = true,
                    _ => return Err((2, format!("-{option}: invalid option"))),
                }
            }
            index += 1;
            continue;
        }
        break;
    }

    let modes = &args[index..];
    if modes.is_empty() {
        let output = if symbolic {
            let value = symbolic_mask(current);
            if print_replayable { format!("umask -S {value}\n") } else { format!("{value}\n") }
        } else if print_replayable {
            format!("umask {current:04o}\n")
        } else {
            format!("{current:04o}\n")
        };
        return Ok((current, Some(output)));
    }
    if modes.len() != 1 {
        return Err((2, "too many arguments".into()));
    }

    let mode = modes[0].as_bytes();
    let next = if mode.first().is_some_and(u8::is_ascii_digit) {
        std::str::from_utf8(mode)
            .ok()
            .and_then(|value| u32::from_str_radix(value, 8).ok())
            .filter(|value| *value <= 0o7777 && mode.iter().all(|byte| (b'0'..=b'7').contains(byte)))
            .ok_or_else(|| (1, format!("{}: octal number out of range", modes[0])))?
    } else {
        symbolic_mode(mode, !current & 0o777)
            .map(|bits| !bits & 0o777)
            .map_err(|message| (1, message))?
    };
    let output = symbolic.then(|| format!("{}\n", symbolic_mask(next)));
    Ok((next, output))
}

fn symbolic_mask(mask: u32) -> String {
    let perm = |shift: u32| {
        let bits = ((!mask) >> shift) & 7;
        let mut value = String::new();
        for (bit, character) in [(4, 'r'), (2, 'w'), (1, 'x')] {
            if bits & bit != 0 {
                value.push(character);
            }
        }
        value
    };
    format!("u={},g={},o={}", perm(6), perm(3), perm(0))
}

// Kept directly from OMP's symbolic umask parser. `initial` is the
// complement of the current umask, as used for `X` and permission copying.
fn symbolic_mode(mode: &[u8], initial: u32) -> Result<u32, String> {
    const ALL: u32 = 0o777;
    let copy = |shift: u32| {
        let bits = (initial >> shift) & 7;
        bits * 0o111
    };
    let mut bits = initial;
    let mut at = 0;
    loop {
        let mut who = 0;
        while let Some(&character) = mode.get(at) {
            who |= match character {
                b'u' => 0o700,
                b'g' => 0o070,
                b'o' => 0o007,
                b'a' => ALL,
                _ => break,
            };
            at += 1;
        }
        if who == 0 {
            who = ALL;
        }
        loop {
            let operation = mode.get(at).copied().unwrap_or(0);
            at += 1;
            if !matches!(operation, b'+' | b'-' | b'=') {
                return Err(format!("`{}': invalid symbolic mode operator", char::from(operation)));
            }
            let mut permissions = 0;
            while let Some(&character) = mode.get(at) {
                match character {
                    b'u' => permissions = copy(6),
                    b'g' => permissions = copy(3),
                    b'o' => permissions = copy(0),
                    b'r' => permissions |= 0o444,
                    b'w' => permissions |= 0o222,
                    b'X' if initial & 0o111 == 0 => {}
                    b'x' | b'X' => permissions |= 0o111,
                    b's' | b't' => {}
                    _ => break,
                }
                at += 1;
            }
            permissions &= who;
            match operation {
                b'+' => bits |= permissions,
                b'-' => bits &= !permissions,
                _ => bits = (bits & !who) | permissions,
            }
            match mode.get(at) {
                None => return Ok(bits),
                Some(b',') => {
                    at += 1;
                    break;
                }
                Some(b'+' | b'-' | b'=') => {}
                Some(&character) => {
                    return Err(format!("`{}': invalid symbolic mode character", char::from(character)));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::execute;

    #[test]
    fn parses_omp_symbolic_modes_and_print_options() {
        for (mode, expected) in [
            ("u=r+w", 0o122),
            ("u=r-w", 0o322),
            ("g+u,o+rwx-u", 0o007),
            ("u=rwx,g=rwx,o=rx", 0o002),
            ("o=u", 0o020),
            ("g+X", 0o022),
        ] {
            let mask = execute(&[mode], 0o022).unwrap().0;
            assert_eq!(mask, expected, "mode {mode}");
        }
        assert_eq!(execute(&[], 0o027).unwrap().1.as_deref(), Some("0027\n"));
        assert_eq!(execute(&["-S"], 0o027).unwrap().1.as_deref(), Some("u=rwx,g=rx,o=\n"));
        assert_eq!(execute(&["-pS"], 0o027).unwrap().1.as_deref(), Some("umask -S u=rwx,g=rx,o=\n"));
        assert_eq!(execute(&["-p"], 0o027).unwrap().1.as_deref(), Some("umask 0027\n"));
        assert!(execute(&["u=rwz"], 0o022).is_err());
        assert!(execute(&["q"], 0o022).is_err());
        assert!(execute(&["0000"], 0o022).unwrap().0 == 0);
        assert!(execute(&["10000"], 0o022).is_err());
    }
}
