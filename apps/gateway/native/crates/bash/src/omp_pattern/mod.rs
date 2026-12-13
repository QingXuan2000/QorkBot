// QorkBot reuses the Bash pattern matcher and POSIX character classes from
// oh-my-pi crates/shell/src/bash/pattern/{strmatch.rs,class.rs} at
// 18eece4314290ecd302b71734673f91027b47c63 (MIT; see ../LICENSE-OMP).
// strmatch.rs is adapted only to enforce an explicit per-match work budget.

mod class;
mod strmatch;

pub(crate) fn matches(pattern: &[u32], value: &[u32], work_limit: usize) -> Option<bool> {
    strmatch::strmatch_bounded(pattern, value, 0, work_limit)
}

#[cfg(test)]
mod tests {
    use super::matches;

    fn units(text: &str) -> Vec<u32> {
        text.chars().map(u32::from).collect()
    }

    #[test]
    fn matches_posix_classes_and_utf8_characters() {
        assert_eq!(matches(&units("[[:alpha:]]*"), &units("中文"), 10_000), Some(true));
        assert_eq!(matches(&units("?"), &units("中"), 10_000), Some(true));
        assert_eq!(matches(&units("[0-9]"), &units("x"), 10_000), Some(false));
    }

    #[test]
    fn reports_work_budget_exhaustion() {
        assert_eq!(matches(&units("*a"), &units("aaaaaaaa"), 0), None);
    }
}
