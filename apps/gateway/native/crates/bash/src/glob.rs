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

pub fn has_extglob(word: &[u8]) -> bool {
    let mut in_class = false;
    let mut i = 0;
    while let Some(&c) = word.get(i) {
        i += 1;
        match c {
            b'[' => in_class = true,
            b']' if in_class => in_class = false,
            b'/' => in_class = false,
            b'\\' => i = i.saturating_add(1).min(word.len()),
            b'?' | b'*' | b'+' | b'@' | b'!' if !in_class && word.get(i) == Some(&b'(') => {
                return true;
            }
            _ => {}
        }
    }
    false
}

/// Match one workspace-relative pathname with OMP's bounded Bash pattern matcher.
pub fn pathname_matches(pattern: &[u8], value: &[u8]) -> Option<bool> {
    pathname_matches_with_options(pattern, value, false, false)
}

/// Match a workspace pathname with Bash's `dotglob` and `nocaseglob` rules.
pub fn pathname_matches_with_options(
    pattern: &[u8],
    value: &[u8],
    dotglob: bool,
    nocase: bool,
) -> Option<bool> {
    const MAX_PATTERN_WORK: usize = 2_000_000;
    if pattern.len().saturating_mul(value.len()) > MAX_PATTERN_WORK {
        return None;
    }
    let pattern = std::str::from_utf8(pattern).ok()?;
    let value = std::str::from_utf8(value).ok()?;
    let pattern = pattern.chars().map(u32::from).collect::<Vec<_>>();
    let value = value.chars().map(u32::from).collect::<Vec<_>>();
    crate::omp_pattern::matches_pathname_with_options(
        &pattern,
        &value,
        dotglob,
        nocase,
        MAX_PATTERN_WORK,
    )
}

/// Match a Bash pattern with the OMP matcher under a bounded work budget.
pub fn pattern_matches(pattern: &[u8], value: &[u8], extglob: bool) -> Option<bool> {
    pattern_matches_with_options(pattern, value, extglob, false)
}

/// Match a shell pattern with optional `nocasematch` case folding.
pub fn pattern_matches_with_options(
    pattern: &[u8],
    value: &[u8],
    extglob: bool,
    nocase: bool,
) -> Option<bool> {
    const MAX_PATTERN_WORK: usize = 2_000_000;
    if pattern.len().saturating_mul(value.len()) > MAX_PATTERN_WORK {
        return None;
    }
    let pattern = std::str::from_utf8(pattern).ok()?;
    let value = std::str::from_utf8(value).ok()?;
    let pattern = pattern.chars().map(u32::from).collect::<Vec<_>>();
    let value = value.chars().map(u32::from).collect::<Vec<_>>();
    crate::omp_pattern::matches_with_options(
        &pattern,
        &value,
        extglob,
        nocase,
        MAX_PATTERN_WORK,
    )
}
