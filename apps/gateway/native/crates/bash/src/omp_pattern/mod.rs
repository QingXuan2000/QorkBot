// QorkBot reuses the Bash pattern matcher and POSIX character classes from
// oh-my-pi crates/shell/src/bash/pattern/{strmatch.rs,class.rs} at
// 18eece4314290ecd302b71734673f91027b47c63 (MIT; see ../LICENSE-OMP).
// strmatch.rs is adapted only to enforce an explicit per-match work budget.

mod class;
mod strmatch;

#[cfg(test)]
fn matches(
    pattern: &[u32],
    value: &[u32],
    extglob: bool,
    work_limit: usize,
) -> Option<bool> {
    matches_with_options(pattern, value, extglob, false, work_limit)
}

pub(crate) fn matches_with_options(
    pattern: &[u32],
    value: &[u32],
    extglob: bool,
    nocase: bool,
    work_limit: usize,
) -> Option<bool> {
    let mut flags = if extglob { strmatch::EXTMATCH } else { 0 };
    if nocase {
        flags |= strmatch::CASEFOLD;
    }
    strmatch::strmatch_bounded(pattern, value, flags, work_limit)
}

#[cfg(test)]
fn matches_pathname(
    pattern: &[u32],
    value: &[u32],
    work_limit: usize,
) -> Option<bool> {
    matches_pathname_with_options(pattern, value, false, false, work_limit)
}

pub(crate) fn matches_pathname_with_options(
    pattern: &[u32],
    value: &[u32],
    dotglob: bool,
    nocase: bool,
    work_limit: usize,
) -> Option<bool> {
    let mut flags = strmatch::PATHNAME | strmatch::EXTMATCH;
    if !dotglob {
        flags |= strmatch::PERIOD;
    }
    if nocase {
        flags |= strmatch::CASEFOLD;
    }
    strmatch::strmatch_bounded(
        pattern,
        value,
        flags,
        work_limit,
    )
}

#[cfg(test)]
mod tests {
    use super::{matches, matches_pathname, matches_pathname_with_options, matches_with_options};

    fn units(text: &str) -> Vec<u32> {
        text.chars().map(u32::from).collect()
    }

    #[test]
    fn matches_posix_classes_and_utf8_characters() {
        assert_eq!(matches(&units("[[:alpha:]]*"), &units("中文"), false, 10_000), Some(true));
        assert_eq!(matches(&units("?"), &units("中"), false, 10_000), Some(true));
        assert_eq!(matches(&units("[0-9]"), &units("x"), false, 10_000), Some(false));
    }

    #[test]
    fn reports_work_budget_exhaustion() {
        assert_eq!(matches(&units("*a"), &units("aaaaaaaa"), false, 0), None);
    }

    #[test]
    fn extglob_is_explicitly_enabled() {
        let pattern = units("@(foo|bar)");
        assert_eq!(matches(&pattern, &units("bar"), false, 10_000), Some(false));
        assert_eq!(matches(&pattern, &units("bar"), true, 10_000), Some(true));
    }

    #[test]
    fn nocasematch_folds_patterns_without_changing_default_matching() {
        let pattern = units("@(Hello|world)");
        assert_eq!(matches(&pattern, &units("hello"), true, 10_000), Some(false));
        assert_eq!(matches_with_options(&pattern, &units("hello"), true, true, 10_000), Some(true));
    }

    #[test]
    fn pathname_options_enable_dotglob_and_nocaseglob() {
        let pattern = units("@(Hello|world).TXT");
        assert_eq!(
            matches_pathname_with_options(&pattern, &units("hello.txt"), false, true, 10_000),
            Some(true)
        );
        assert_eq!(
            matches_pathname_with_options(&units("*.TXT"), &units(".hidden.txt"), false, true, 10_000),
            Some(false)
        );
        assert_eq!(
            matches_pathname_with_options(&units("*.TXT"), &units(".hidden.txt"), true, true, 10_000),
            Some(true)
        );
    }

    #[test]
    fn pathname_matcher_keeps_wildcards_within_components_and_excludes_hidden_names() {
        let matches_path = |pattern: &str, value: &str| {
            matches_pathname(&units(pattern), &units(value), 10_000)
        };
        assert_eq!(matches_path("*.txt", "nested/file.txt"), Some(false));
        assert_eq!(matches_path("nested/*.txt", "nested/file.txt"), Some(true));
        assert_eq!(matches_path("*", ".hidden"), Some(false));
        assert_eq!(matches_path("@(a|b).txt", "b.txt"), Some(true));
        assert_eq!(matches_path("@(.hidden|a).txt", ".hidden.txt"), Some(true));
    }
}
