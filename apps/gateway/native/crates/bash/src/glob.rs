// From omp-shell bash/vm/glob.rs (MIT), see LICENSE-OMP.
pub fn has_meta(word: &[u8], extglob: bool) -> bool {
    let mut open = false;
    let mut i = 0;
    while let Some(&c) = word.get(i) {
        i += 1;
        match c {
            b'?' | b'*' => return true,
            b'[' => open = true,
            b']' if open => return true,
            b'/' => open = false,
            b'+' | b'@' | b'!' if extglob && word.get(i) == Some(&b'(') => return true,
            b'\\' => {
                if i == word.len() {
                    return false;
                }
                i += 1;
            }
            _ => {}
        }
    }
    false
}

/// Match a Bash pattern with the OMP matcher under a bounded work budget.
pub fn pattern_matches(pattern: &[u8], value: &[u8], extglob: bool) -> Option<bool> {
    const MAX_PATTERN_WORK: usize = 2_000_000;
    if pattern.len().saturating_mul(value.len()) > MAX_PATTERN_WORK {
        return None;
    }
    let pattern = std::str::from_utf8(pattern).ok()?;
    let value = std::str::from_utf8(value).ok()?;
    let pattern = pattern.chars().map(u32::from).collect::<Vec<_>>();
    let value = value.chars().map(u32::from).collect::<Vec<_>>();
    crate::omp_pattern::matches(&pattern, &value, extglob, MAX_PATTERN_WORK)
}
