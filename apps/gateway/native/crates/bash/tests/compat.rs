use qorkbot_bash::{Host, execute};
struct NoIo;
impl Host for NoIo {
    fn read(&self, _: &str) -> Result<String, &'static str> {
        Err("read_denied")
    }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Err("glob_denied")
    }
}

struct Files;
impl Host for Files {
    fn read(&self, _: &str) -> Result<String, &'static str> {
        Err("read_denied")
    }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Err("glob_denied")
    }
    fn file_test(
        &self,
        path: &str,
        test: qorkbot_bash::FileTest,
    ) -> Result<bool, &'static str> {
        let (is_file, is_dir, bytes) = match path {
            "file.txt" => (true, false, 4),
            "empty.txt" => (true, false, 0),
            "folder" => (false, true, 0),
            _ => return Ok(false),
        };
        Ok(match test {
            qorkbot_bash::FileTest::Exists => true,
            qorkbot_bash::FileTest::RegularFile => is_file,
            qorkbot_bash::FileTest::Directory => is_dir,
            qorkbot_bash::FileTest::NonEmpty => bytes > 0,
        })
    }
}

struct SourceFile(&'static str);
impl Host for SourceFile {
    fn read(&self, path: &str) -> Result<String, &'static str> {
        match path {
            "init.sh" => Ok(self.0.to_owned()),
            "scripts/path-init.sh" => Ok("PATH_SOURCE=loaded\n".to_owned()),
            _ => Err("read_denied"),
        }
    }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Err("glob_denied")
    }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([
            ("PWD".into(), "/workspace/bot".into()),
            ("HOME".into(), "/workspace/bot".into()),
            ("PATH".into(), "/workspace/bot/scripts:/usr/bin:/bin".into()),
        ])
    }
}

#[test]
fn source_runs_in_current_shell_and_keeps_functions() {
    let host = SourceFile("VALUE=loaded\nhelper() { echo $VALUE:$1; }\n");
    assert_eq!(execute("source init.sh; helper arg", &host).unwrap(), ("loaded:arg\n".into(), 0));
    assert_eq!(execute(". init.sh; echo $VALUE", &host).unwrap(), ("loaded\n".into(), 0));

    let returning = SourceFile("echo source:$1; return 7; echo unreachable\n");
    assert_eq!(
        execute(
            "set -- caller; source -- init.sh sourced; status=$?; echo $status:$1",
            &returning,
        )
        .unwrap(),
        ("source:sourced\n7:caller\n".into(), 0),
    );
}

#[test]
fn here_documents_expand_into_invocation_stdin() {
    let host = NoIo;
    assert_eq!(
        execute(
            "value=world; read line <<EOF\nhello $value $(printf there)\nEOF\necho \"$line\"",
            &host,
        )
        .unwrap(),
        ("hello world there\n".into(), 0),
    );
    assert_eq!(
        execute(
            "value=world; read -r line <<'EOF'\n$value \\\"quoted\\\"\nEOF\necho \"$line\"",
            &host,
        )
        .unwrap(),
        ("$value \\\"quoted\\\"\n".into(), 0),
    );
    assert_eq!(
        execute("read line <<-EOF\n\tstripped\n\tEOF\necho \"$line\"", &host).unwrap(),
        ("stripped\n".into(), 0),
    );
    assert_eq!(
        execute(
            "read line <<FIRST <<SECOND\nfirst\nFIRST\nsecond\nSECOND\necho \"$line\"",
            &host,
        )
        .unwrap(),
        ("second\n".into(), 0),
    );
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_here_document_expansion_and_tab_stripping() {
    use std::process::Command;

    for script in [
        "value=world; read line <<EOF\nhello $value $(printf there)\nEOF\necho \"$line\"",
        "read -r literal <<'EOF'\n$value \\\"quoted\\\"\nEOF\necho \"$literal\"",
        "read line <<-EOF\n\tstripped\n\tEOF\necho \"$line\"",
        "read line <<FIRST <<SECOND\nfirst\nFIRST\nsecond\nSECOND\necho \"$line\"",
    ] {
        let oracle = Command::new("bash").arg("-c").arg(script).output().unwrap();
        assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
        assert_eq!(
            execute(script, &NoIo),
            Ok((
                String::from_utf8(oracle.stdout).unwrap(),
                oracle.status.code().unwrap() as u8,
            )),
        );
    }
}

#[test]
fn bash_source_tracks_source_and_function_frames() {
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    let source = "echo source:${BASH_SOURCE[0]}:${BASH_SOURCE[1]}:${#BASH_SOURCE[@]}; helper() { echo function:${BASH_SOURCE[0]}:${BASH_SOURCE[1]}:${BASH_SOURCE[2]}:${#BASH_SOURCE[@]}; }; helper\n";
    let host = SourceFile(
        source,
    );
    let script = "echo main:${BASH_SOURCE[0]}:${#BASH_SOURCE[@]}; source init.sh; helper";
    let workspace = std::env::temp_dir().join(format!(
        "qorkbot-bash-source-{}",
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    ));
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("init.sh"), source).unwrap();
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert_eq!(oracle.status.code(), Some(0));
    assert_eq!(
        execute(script, &host).unwrap(),
        (
            String::from_utf8(oracle.stdout).unwrap(),
            oracle.status.code().unwrap() as u8,
        ),
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn funcname_tracks_nested_function_and_source_frames() {
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    let source = "echo source:${FUNCNAME[0]}:${#FUNCNAME[@]}; nested() { echo nested:${FUNCNAME[0]}:${FUNCNAME[1]}:${FUNCNAME[2]}:${#FUNCNAME[@]}; }; nested\n";
    let host = SourceFile(source);
    let script = "echo main:${FUNCNAME[0]}:${#FUNCNAME[@]}; inline() { echo inline:${FUNCNAME[0]}:${FUNCNAME[1]}:${#FUNCNAME[@]}; }; inline; source init.sh; nested";
    let workspace = std::env::temp_dir().join(format!(
        "qorkbot-funcname-{}",
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    ));
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("init.sh"), source).unwrap();
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert_eq!(oracle.status.code(), Some(0));
    assert_eq!(
        execute(script, &host).unwrap(),
        (
            String::from_utf8(oracle.stdout).unwrap(),
            oracle.status.code().unwrap() as u8,
        ),
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn extdebug_records_source_arguments_in_the_dynamic_argument_stack() {
    let host = SourceFile("printf 'source:%s:%s\\n' \"${BASH_ARGC[*]}\" \"${BASH_ARGV[*]}\"\n");
    assert_eq!(
        execute("shopt -s extdebug; source init.sh one 'two words'", &host).unwrap(),
        ("source:2 0:two words one\n".into(), 0),
    );
}

#[test]
fn bash_lineno_tracks_nested_function_and_source_call_sites() {
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    let source = "helper() {\n  leaf\n}\nleaf() {\n  echo ${BASH_LINENO[*]}\n}\nhelper\n";
    let host = SourceFile(source);
    let script = "outer() {\n  source init.sh\n}\nouter\n";
    let workspace = std::env::temp_dir().join(format!(
        "qorkbot-bash-lineno-{}",
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    ));
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("init.sh"), source).unwrap();
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert_eq!(oracle.status.code(), Some(0));
    assert_eq!(
        execute(script, &host).unwrap(),
        (
            String::from_utf8(oracle.stdout).unwrap(),
            oracle.status.code().unwrap() as u8,
        ),
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_lineno_in_top_level_functions_and_subshells() {
    use std::process::Command;

    let script = "printf 'top:%s\\n' \"$LINENO\"\nf(){ printf 'function:%s length:%s fallback:%s\\n' \"$LINENO\" \"${#LINENO}\" \"${LINENO:-missing}\"; }\nf\n( printf 'subshell:%s\\n' \"$LINENO\" )";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &NoIo),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
    );
}

#[test]
fn source_searches_workspace_path_when_sourcepath_is_enabled() {
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    let host = SourceFile("");
    let workspace = std::env::temp_dir().join(format!(
        "qorkbot-sourcepath-{}",
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    ));
    fs::create_dir_all(workspace.join("scripts")).unwrap();
    fs::write(workspace.join("scripts/path-init.sh"), "PATH_SOURCE=loaded\n").unwrap();
    let script = "shopt -q sourcepath; echo default:$?; source path-init.sh; echo value:$PATH_SOURCE; source -p \"$PWD/scripts\" path-init.sh; echo explicit:$PATH_SOURCE; source -p \"$PWD/missing\" path-init.sh; echo missing:$?; shopt -u sourcepath; source path-init.sh; echo disabled:$?; shopt -s sourcepath; source path-init.sh; echo enabled:$?:$PATH_SOURCE";
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .env("PATH", format!("{}:/usr/bin:/bin", workspace.join("scripts").display()))
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert_eq!(oracle.status.code(), Some(0));
    assert_eq!(
        execute(script, &host).unwrap(),
        (String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8),
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn eval_runs_expanded_text_in_the_current_shell() {
    assert_eq!(
        execute("eval 'VALUE=loaded; helper() { echo $VALUE:$1; }'; helper arg", &NoIo).unwrap(),
        ("loaded:arg\n".into(), 0),
    );
    assert_eq!(
        execute("eval -- 'echo first' 'echo second'", &NoIo).unwrap(),
        ("first echo second\n".into(), 0),
    );
    assert_eq!(execute("eval", &NoIo).unwrap(), (String::new(), 0));
}

#[test]
fn indirect_parameter_expansion_reads_a_named_scalar() {
    assert_eq!(
        execute("VALUE=loaded; reference=VALUE; echo ${!reference}", &NoIo).unwrap(),
        ("loaded\n".into(), 0),
    );
    assert_eq!(
        execute("VALUE=; reference=VALUE; set -u; echo ${!reference}", &NoIo).unwrap(),
        ("\n".into(), 0),
    );
    assert_eq!(
        execute("reference=MISSING; set -u; echo ${!reference}", &NoIo),
        Err("bash_unbound_variable"),
    );
}

#[test]
fn parameter_error_operator_distinguishes_unset_from_empty() {
    assert_eq!(
        execute("VALUE=; echo ${VALUE?required}", &NoIo).unwrap(),
        ("\n".into(), 0),
    );
    assert_eq!(
        execute("VALUE=; echo ${VALUE:?must be set}", &NoIo),
        Err("bash_parameter_error"),
    );
    assert_eq!(
        execute("VALUE=ready; echo ${VALUE:?must be set}", &NoIo).unwrap(),
        ("ready\n".into(), 0),
    );
}

struct WorkingDirectory(String);
impl Host for WorkingDirectory {
    fn read(&self, _: &str) -> Result<String, &'static str> {
        Err("read_denied")
    }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Err("glob_denied")
    }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([("PWD".into(), self.0.clone())])
    }
}

struct MissingCommands;
impl Host for MissingCommands {
    fn read(&self, _: &str) -> Result<String, &'static str> {
        Err("read_denied")
    }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Err("glob_denied")
    }
    fn external(&self, _: &[String], _: &str) -> Result<(String, u8), &'static str> {
        Ok((String::new(), 127))
    }
}

struct LookupHost;
impl Host for LookupHost {
    fn read(&self, _: &str) -> Result<String, &'static str> {
        Err("read_denied")
    }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Err("glob_denied")
    }
    fn resolve_external(&self, name: &str, path: &str) -> Result<Option<String>, &'static str> {
        let first = path.split(':').find(|directory| matches!(*directory, "/bin" | "/usr/bin"));
        Ok((name == "grep").then(|| match first {
            Some("/usr/bin") => "/usr/bin/grep".to_owned(),
            _ => "/bin/grep".to_owned(),
        }))
    }
}

struct DirectoryHost { workspace: String }
impl Host for DirectoryHost {
    fn read(&self, path: &str) -> Result<String, &'static str> {
        match path {
            "sub/value.txt" => Ok("from-sub\n".into()),
            _ => Err("read_denied"),
        }
    }
    fn glob(&self, pattern: &str) -> Result<Vec<String>, &'static str> {
        Ok(if pattern == "sub/*.txt" { vec!["sub/value.txt".into()] } else { vec![] })
    }
    fn file_test(&self, path: &str, test: qorkbot_bash::FileTest) -> Result<bool, &'static str> {
        Ok(match (path, test) {
            (".", qorkbot_bash::FileTest::Directory) | ("sub", qorkbot_bash::FileTest::Directory)
            | ("-", qorkbot_bash::FileTest::Directory) => true,
            ("sub/value.txt", qorkbot_bash::FileTest::RegularFile)
            | ("sub/value.txt", qorkbot_bash::FileTest::Exists) => true,
            _ => false,
        })
    }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([
            ("PWD".into(), self.workspace.clone()),
            ("HOME".into(), self.workspace.clone()),
        ])
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_bash() {
    for script in [
        r"echo -n first",
        r"echo -ne 'one\ntwo' tail",
        r"echo -en 'one\ctwo' tail",
        r"echo -e '\q'",
        r"echo -eE '\n'",
        r"echo -e 'A\x42\u0043\0101'",
        // omp-shell tests/obash.rs: for_loop_prints_one_two
        "for i in 1 2; do echo $i; done",
        "echo $((2+2)) $((1 + 2 * 3))",
        "((0))",
        "((4))",
        "n=7; echo $((n-2))",
        "for ((i=0; i<3; i++)); do echo $i; done",
        "case feature in f*) echo prefix;; *) echo other;; esac",
        "case abc in [a-z][a-z][a-z]) echo letters;; esac",
        "case x in x) echo first;;& *) echo fallback;; esac",
        "case x in x) echo first;& y) echo second;; esac",
        "[[ bar == @(foo|bar) ]] || echo literal-extglob",
        "shopt -s extglob; [[ bar == @(foo|bar) ]] && echo same-line-extglob",
        "shopt -s extglob\n[[ bar == @(foo|bar) ]] && echo extglob",
        "shopt -s extglob\ncase bar in @(foo|bar)) echo case-extglob;; esac",
        "shopt -s extglob\nx=foobar; echo ${x#@(foo|bar)}",
        "shopt -s extglob\nshopt -q extglob && echo enabled\nshopt -u extglob\nshopt -q extglob || echo disabled",
        "[[ -n value && 2 -lt 3 ]] && echo condition",
        "[[ abc123 =~ ^[a-z]+[0-9]+$ ]] && echo regex-match",
        "[[ value =~ ^(foo|bar)$ ]] && echo regex-alternative",
        r#"pattern='^[0-9]{2}$'; [[ 42 =~ $pattern ]] && echo regex-variable"#,
        r#"[[ a.b =~ "." ]] || echo quoted-regex-literal"#,
        r#"[[ foobar =~ (foo)(bar) ]] && printf '<%s>\n' "${BASH_REMATCH[@]}"; [[ missing =~ (value) ]]; echo count:${#BASH_REMATCH[@]}"#,
        "[[ 中 =~ . ]] && echo regex-utf8",
        r#"empty=; [[ -v empty ]] && echo scalar-set; [[ -v missing ]] || echo scalar-unset"#,
        r#"items=([2]=value); index=2; [[ -v items[index] ]] && echo element-set; [[ -v items[1] ]] || echo element-hole; [[ -v items[@] ]] && echo array-values; [[ -v items ]] || echo array-name-unset"#,
        "[[ abc == a* ]] && echo pattern",
        "[[ alpha == [[:alpha:]]* ]] && echo posix-class",
        "[[ 中 == ? ]] && echo utf8-character",
        "[[ abc == \"a*\" ]] || echo literal-pattern",
        "case star in \"*\") echo literal-star;; *) echo wrong;; esac",
        "case value in \"*\") echo wrong;; *) echo quoted-pattern;; esac",
        "[[ value != other ]] || echo wrong",
        r"echo $'first\tsecond\nthird'",
        "x=$(false); echo $?; x=$(echo hi); echo $x",
        r#"x='two words'; echo "$x" a\ b '$x'"#,
        r#"echo "$(printf '%s\n' abc)" "#,
        r#"false && echo no || echo $?; ! true"#,
        r#"false | true; echo default:$?; set -o pipefail; false | true; echo pipefail:$?; set +o pipefail; false | true; echo reset:$?"#,
        r#"false | true; printf 'pipe:%s,%s scalar:%s len:%s\n' "${PIPESTATUS[@]}" "$PIPESTATUS" "${#PIPESTATUS[@]}"; set -o pipefail; false | true; printf 'pipefail:%s:%s,%s\n' "$?" "${PIPESTATUS[@]}"; true; printf 'single:%s:%s\n' "${PIPESTATUS[@]}" "$PIPESTATUS""#,
        r#"set -e; false || echo recovered; if false; then echo no; fi; echo after-if; false | true; echo pipeline-safe; set -o pipefail; false | true; echo unreachable"#,
        r#"set -e; true && false; echo unreachable"#,
        r#"set -e; while false; do echo no; done; echo after-loop"#,
        r#"set -e; ! false; ! true || echo inverted-recovery; echo after-negation"#,
        r#"set -e; value=$(false; echo substitution-continued); echo "$value"; echo parent-continued"#,
        r#"shopt -q inherit_errexit; echo default:$?; shopt -s inherit_errexit; shopt -q inherit_errexit; echo enabled:$?; shopt -u inherit_errexit; shopt -q inherit_errexit; echo disabled:$?"#,
        r#"shopt -s inherit_errexit; set -e; value=$(false; echo substitution-never); echo parent-never"#,
        r#"shopt -s nullglob; shopt -p nullglob extglob; echo status:$?"#,
        "shopt -p extglob nullglob",
        r#"set -e; value=$(set -e; false; echo never); echo parent-never"#,
        r#"set -euo pipefail; false || echo recovered; echo after; set +eu; set +o pipefail; set -- first second; echo "$2""#,
        r#"set -euo pipefail; false | true; echo unreachable"#,
        r#"set first 'two words'; printf '<%s>\n' "$@""#,
        r#"set -u; value=; echo "${missing:-fallback}:$value"; set +u; echo "$missing""#,
        r#"set -o nounset; value=; echo "${missing:-fallback}:$value"; set +o nounset; echo "$missing""#,
        r#"set -u; items=(); echo count:${#items[@]}; items[0]=value; unset 'items[1]'; echo hole-length:${#items[1]}"#,
        r##"f(){ printf '%s:%s\n' "$1" "$#"; }; f 'a b' c"##,
        r#"set -- root; shopt -s extdebug; outer(){ printf 'outer:%s:%s\n' "${BASH_ARGC[*]}" "${BASH_ARGV[*]}"; inner a b; }; inner(){ printf 'inner:%s:%s\n' "${BASH_ARGC[*]}" "${BASH_ARGV[*]}"; }; outer x 'two words'"#,
        r#"f(){ printf 'disabled:<%s>:<%s>\n' "${BASH_ARGC[*]}" "${BASH_ARGV[*]}"; }; f one two"#,
        r#"f(){ shift; printf '%s:%s:%s\n' "$#" "$1" "$2"; }; f first 'two words' last"#,
        r#"f(){ shift -- 2; printf '<%s>\n' "$@"; }; f one two three four"#,
        r#"f(){ shift 0; printf '%s:%s\n' "$#" "$1"; }; f one two"#,
        r#"f(){ shift 3; echo status:$?; }; f one two"#,
        r#"set -- root 'two words'; f(){ set -- local 'other words'; printf 'fn:%s:%s:%s\n' "$#" "$1" "$2"; }; f ignored; printf 'outer:%s:%s\n' "$#" "$2"; for item; do echo "$item"; done"#,
        r#"set --; echo count:$#; for item; do echo wrong; done"#,
        r#"f(){ echo before; return 7; echo after; }; f; echo status:$?; echo next"#,
        r#"f(){ false; return; echo wrong; }; f; echo status:$?"#,
        r#"inner(){ return 3; echo wrong; }; outer(){ inner; echo inner:$?; return 5; echo wrong; }; outer; echo outer:$?"#,
        r#"f(){ for x in one two; do return 6; done; echo wrong; }; f; echo status:$?"#,
        r#"for i in 1 2 3; do echo $i; break; done; echo done"#,
        r#"for i in 1 2 3; do if [ "$i" = 2 ]; then continue; fi; echo $i; done"#,
        r#"for i in 1 2; do for j in a b; do echo "$i$j"; break 2; done; echo wrong; done; echo done"#,
        r#"for i in 1 2; do for j in a b; do echo "$i$j"; continue 2; echo wrong; done; echo wrong; done; echo done"#,
        r#"for ((i=1; i<=3; i++)); do if ((i==2)); then continue; fi; echo $i; done"#,
        r#"set -- -ab -c value tail; while getopts "abc:" option; do printf "<%s:%s:%s>\n" "$option" "$OPTARG" "$OPTIND"; done; printf "end:%s:%s\n" "$OPTIND" "$4""#,
        r#"set -- -z -a; while getopts ":a:" option; do printf "<%s:%s:%s>\n" "$option" "$OPTARG" "$OPTIND"; done; printf "end:%s:%s:%s\n" "$?" "$OPTIND" "${OPTARG-unset}""#,
        r#"set -- one -x value tail; while getopts ":x:" option -x value tail; do printf "<%s:%s:%s>\n" "$option" "$OPTARG" "$OPTIND"; done"#,
        r#"set -- -a -b; getopts ab option; getopts ab option; OPTIND=1; getopts ab option; printf "%s:%s\n" "$option" "$OPTIND""#,
        r#"mapfile -t rows <<< $'one\ntwo'; printf '<%s>\n' "${rows[@]}""#,
        r#"mapfile rows <<< $'one\ntwo'; printf '<%s>' "${rows[@]}""#,
        r#"rows=(zero tail); mapfile -n 1 -t -O 1 rows <<< $'one\ntwo'; printf '<%s>\n' "${rows[@]}""#,
        r#"mapfile -s 1 -t rows <<< $'skip\nfirst\nsecond'; printf '<%s>\n' "${rows[@]}""#,
        r#"mapfile -d : -t rows <<< 'one:two'; printf '<%s>\n' "${rows[@]}""#,
        r#"mapfile -u 0 -t rows <<< $'one\ntwo'; printf '<%s>\n' "${rows[@]}""#,
        r#"mapfile -u00 -t rows <<< 'zero descriptor'; printf '%s\n' "${rows[0]}""#,
        r#"callback(){ printf 'cb:%s:%s:%s\n' "$1" "$2" "${rows[0]-missing}"; }; mapfile -C callback -c 1 -t rows <<< $'one\ntwo'; printf 'rows:%s:%s\n' "${rows[0]}" "${rows[1]}""#,
        r#"total=0; callback(){ total=$((total+1)); }; mapfile -C callback -c1 rows <<< $'one\ntwo'; echo callback-count:$total"#,
        r#"callback(){ if [ "$1" = 0 ]; then read -r next; fi; printf 'cb:%s:%s:%s\n' "$1" "$2" "$next"; }; mapfile -C callback -c1 -t rows <<< $'one\ntwo\nthree'; printf 'rows:<%s>\n' "${rows[@]}""#,
        r#"readarray -t <<< $'one\ntwo'; printf '<%s>\n' "${MAPFILE[@]}""#,
        r#"mapfile -n 1 -t rows <<< $'one\ntwo'; read -r next; printf '%s:%s:%s\n' "${rows[0]}" "$next" "$?""#,
        r#"read value <<< 'one two'; printf '<%s>\n' "$value""#,
        r#"read -r <<< 'one two'; printf '<%s>\n' "$REPLY""#,
        r#"read -- <<< 'one two'; printf '<%s>\n' "$REPLY""#,
        r#"read -p 'Name: ' value <<< 'Ada'; printf '<%s>\n' "$value""#,
        r#"read -s silent <<< 'silent input'; read -e line <<< 'edit input'; read -E line2 <<< 'edit E input'; read -i initial line3 <<< 'actual input'; printf '<%s>|<%s>|<%s>|<%s>\n' "$silent" "$line" "$line2" "$line3""#,
        r#"read -rse raw <<< 'a\ b'; read -Ei seed edited <<< 'line'; read -iattached inline <<< 'attached text'; printf '<%s>|<%s>|<%s>\n' "$raw" "$edited" "$inline""#,
        r#"read -t0 ready <<< 'available'; ready_status=$?; printf 'zero:<%s>:<%s>\n' "$ready_status" "${ready-unset}"; read -t 0.1 value <<< 'received'; printf 'positive:<%s>\n' "$value"; read -u0 descriptor <<< 'fd zero'; printf 'fd:<%s>\n' "$descriptor""#,
        r#"read -p 'Items: ' -a values <<< 'one two'; printf '<%s>\n' "${values[@]}""#,
        r#"read first rest <<< 'one two three'; printf '<%s>|<%s>\n' "$first" "$rest""#,
        r#"read -a values <<< 'one two three'; printf '<%s>\n' "${values[@]}""#,
        r#"IFS=:; read -a values <<< 'one:two::four:'; printf '<%s>\n' "${values[@]}""#,
        r#"read -r value <<< 'a\ b'; printf '<%s>\n' "$value""#,
        r#"read value <<< 'a\ b'; printf '<%s>\n' "$value""#,
        r#"read -d : value <<< 'one:two'; printf '<%s>\n' "$value""#,
        r#"read -d : value <<< 'one\:two:next'; printf '<%s>\n' "$value""#,
        r#"read -n 3 value <<< 'abcdef'; printf '<%s>\n' "$value""#,
        r#"read -N 3 value <<< 'abcdef'; printf '<%s>:%s\n' "$value" "$?""#,
        r#"read -n 0 value <<< 'abcdef'; printf '<%s>:%s\n' "$value" "$?""#,
        r#"read value <<< $'hello\\\nworld'; printf '<%s>\n' "$value""#,
        r#"IFS=:; read first rest <<< 'one:two:three'; printf '<%s>|<%s>\n' "$first" "$rest""#,
        r#"while read -r line; do printf '<%s>\n' "$line"; done <<< $'one\ntwo\n'"#,
        r#"printf '%s\n' one two | while read line; do echo "$line"; done"#,
        r#"printf '%04d %.3s %-4s %x %X %#x\n' 7 abcdef hi 255 255 255"#,
        r#"printf '<%*.*s>|<%-*s>|<%.*s>\n' 8 3 abcdef -6 'two words' -1 full"#,
        r#"printf '%0*d|%*s\n' 6 12 -5 hello"#,
        r#"printf 'abc%n:%s\n' count value; printf 'count:%s\n' "$count""#,
        r#"printf '中%n:%s\n' count value; printf 'bytes:%s\n' "$count""#,
        r#"printf 'xx%s%n\n' one first two second; printf 'counts:%s:%s\n' "$first" "$second""#,
        r#"printf '%+05d|%#06x\n' -12 31"#,
        r#"printf '%f|%.2e|%g|%#g|%05.1f|%-8.3e|%.0e|%#.0f|%a|%A|%.2a|%10.1a\n' 1.5 12345.678 0.0000123 1.0 2.345 0.002 5.0 3.0 1.0 255.0 3.3 2.5"#,
        r#"printf '%a|%A|%f\n' 0 255.0 -inf"#,
        r#"printf '%d:%s\n' 1 one 2 two"#,
        r#"printf '%u:%o\n' 12 12"#,
        r#"printf '%ld:%i\\n' 123 -2"#,
        r#"printf '%#o:%#.0o:%#.4o\\n' 8 0 8"#,
        r#"printf '%3c:%c\n' a b"#,
        r#"printf '%b\n' 'one\ttwo\nthree'"#,
        r#"printf '%b\n' '\101\x42\u0043\U00000044'"#,
        r#"printf '<%b>tail\n' 'one\cignored'"#,
        r#"printf '%q|%#q\n' 'hello world' 'hello world'"#,
        r#"printf '%q\n' 'a'\''b'"#,
        r#"printf -v result '%s:%04d' alpha 7; printf '<%s>' "$result""#,
        r#"x=outer; printf -v x '%s/%s' left right; printf '%s' "$x""#,
        r#"items=(one two); printf -v 'items[1]' '%s:%d' changed 2; printf '<%s>\n' "${items[@]}""#,
        r#"items=(one two); printf -v items '%s' changed; printf '<%s>\n' "${items[@]}""#,
        r#"printf '%q\n' $'line\nbreak'"#,
        r#"printf '%q\n' $'\u0085'"#,
        r#"printf '%q\n' '中文 hello'"#,
        r#"printf '\e[%sm%s\e[0m\n' 31 red"#,
        r#"printf '%s' tail | { read value; echo "$?:$value"; }"#,
        r#"x=outer; f(){ local x=inner; echo "$x"; }; f; echo "$x""#,
        r#"x=outer; outer(){ local x=inner; inner(){ local x=nested; echo "$x"; }; inner; echo "$x"; }; outer; echo "$x""#,
        r#"f(){ local x; echo "<$x>"; x=changed; }; f"#,
        r#"x=outer; f(){ local -a x=inner; printf '<%s>\n' "${x[@]}"; }; f; echo "$x""#,
        r#"f(){ local -a values; values=(one 'two words'); printf '<%s>\n' "${values[@]}"; }; f"#,
        r#"f(){ printf '<%s>\n' "$@"; }; f 'two words' '' tail"#,
        r#"f(){ printf '<%s>\n' pre"$@"post; }; f 'two words' '' tail"#,
        r#"f(){ printf '<%s>\n' pre"$@"post; }; f"#,
        r#"f(){ printf '<%s>\n' "$*"; }; f 'two words' '' tail"#,
        r#"items=(one 'two words' ''); printf '<%s>\n' pre"${items[@]}"post"#,
        r#"items=(one 'two words' ''); printf '<%s>\n' "${items[*]}""#,
        r#"for i in one two; do if [ "$i" = one ]; then echo 1; else echo "$i"; fi; done"#,
        r#"x=y; while test "$x" = y; do echo ok; x=n; done"#,
        r#"printf '%s\n' a b c | cat | wc -l"#,
        r#"wc -w <<< "one two""#,
        r#"echo start; (exit 7); echo $?; exit 3; echo skipped"#,
        r#"x=abc; echo "${#x}" "${missing:-default}""#,
        r#"echo "${missing-default}"; echo "${missing:=fallback}" "$missing"; echo "${missing:+set}""#,
        r#"empty=; echo "${empty:-fallback}" "${empty:+wrong}"; echo "${empty:=assigned}" "$empty""#,
        r#"x="a b"; printf '<%s>\n' $x "$x" "" "#,
        r#"x=before; echo hi | x=after; echo "$x""#,
        r#"items=(one 'two words' ''); printf '<%s>\n' "${items[@]}""#,
        r#"items=([2]=three [0]=one); items+=(four); printf '<%s>\n' "${items[@]}""#,
        r#"items=(one two); items[4]=five; printf '%s:%s:%s\n' "${#items[@]}" "${items[0]}" "${items[4]}""#,
        r#"items=(one 'two words'); for item in "${items[@]}"; do printf '<%s>\n' "$item"; done"#,
        r#"items=(one two); unset items; echo "${#items[@]}""#,
        r#"items=(one two three); unset 'items[1]'; printf '%s:%s:%s:%s\n' "${#items[@]}" "${items[0]}" "${items[1]}" "${items[2]}""#,
        r#"items=(one two); unset 'items[@]'; echo "${#items[@]}""#,
        r#"items=(one two); unset 'items[1]'; items+=(three); printf '<%s>\n' "${items[@]}""#,
        r#"items=(one); items[0]+=two; items+=(three); printf '<%s>\n' "${items[@]}""#,
        r#"x=abcabc; printf '%s:%s:%s:%s\n' "${x#a*c}" "${x##a*c}" "${x%a*c}" "${x%%a*c}""#,
        r#"x=abcdef; printf '%s:%s:%s\n' "${x:1:3}" "${x: -2}" "${x:2}""#,
        r#"x=abcabc; printf '%s:%s:%s:%s:%s\n' "${x/a/X}" "${x//a/X}" "${x/#a/X}" "${x/%bc/X}" "${x/b*c/X}""#,
        r#"x=abcabc; printf '%s:%s\n' "${x/bc/}" "${x/bc/Z}""#,
        r#"x=abc; echo "${x/b/&X}""#,
        r#"VALUE=loaded; reference=VALUE; echo "${!reference}""#,
        r#"VALUE=ready; echo "${VALUE?required}" "${VALUE:?required}""#,
        r#"value='hello world'; lower=ready; upper=LOUD; echo ${value@Q}:${lower@U}:${upper@L}:${lower@u}"#,
        r#"value=heLLo; echo ${value^}:${value^^}:${value,}:${value,,}:${value~}:${value~~}"#,
        r#"value=abz; echo ${value^^[ab]}:${value,,[bz]}:${value~[a]}:${value~~[a-z]}"#,
        r#"caseform=heLLo; echo ${caseform^^[hL]}:${caseform,,[L]}"#,
        r#"items=(heLLo world); echo ${items[0]^^[hL]}:${items[1]^}"#,
        r#"empty=; items=(first); set -- positional; test -v empty; scalar=$?; test -v 'items[0]'; array=$?; test -v 'items[1]'; hole=$?; test -v 0 && test -v 1; positional=$?; echo testv:$scalar:$array:$hole:$positional"#,
        r#"counter=1; let -- 'counter++' 'counter=counter+2'; let 'counter==4'; status=$?; echo let:$counter:$status; let 'counter==0'; echo false-status:$?"#,
        r#"set -eu; [[ $- == *e* && $- == *u* ]]; enabled=$?; set +e; [[ $- == *e* ]]; disabled=$?; echo flags:$enabled:$disabled"#,
        r#"QORK_TEST_A=one; QORK_TEST_B=two; QORK_TEST_ARRAY=(x y); printf '<%s>\n' "${!QORK_TEST_@}"; printf 'star:<%s>\n' "${!QORK_TEST_*}"; IFS=,; printf 'comma:<%s>\n' "${!QORK_TEST_*}"; IFS=; printf 'empty:<%s>\n' "${!QORK_TEST_*}""#,
        r#"IFS=,; csv=alpha,,omega,; set -- $csv; printf 'csv:<%s>\n' "$@"; IFS=' ,'; csv='alpha, beta ,,gamma'; set -- $csv; printf 'mixed:<%s>\n' "$@"; IFS=; csv=x,y; set -- $csv; printf 'empty:<%s>\n' "$@""#,
        r#"printf 'brace:<%s>\n' pre{a,b}{1..2}; printf 'seq:<%s>\n' {03..01} {a..e..2}; value=ready; printf 'opaque:<%s>\n' "$value" '{x,y}'; set +B; printf 'disabled:<%s>\n' {x,y}; set -B; printf 'enabled:<%s>\n' {x,y}"#,
    ] {
        let oracle = std::process::Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert!(oracle.stderr.is_empty(), "{script}");
        assert_eq!(
            execute(script, &NoIo),
            Ok((
                String::from_utf8(oracle.stdout).unwrap(),
                oracle.status.code().unwrap() as u8
            )),
            "{script}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_arithmetic_operators_and_indexed_arrays() {
    use std::process::Command;

    let script = r#"x=2; y=$((x += 3, x ** 2)); printf 'power:%s:%s\n' "$x" "$y"; printf 'bits:%s logic:%s ternary:%s\n' "$((1 << 5 | 3))" "$((0 && 1/0 || 7))" "$((x > 3 ? x : -1))"; a=(4 7); ((a[1]++)); ((a[0] |= 8)); printf 'array:%s:%s\n' "${a[0]}" "${a[1]}""#;
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &NoIo),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
    );
}

#[test]
fn exposes_pipe_statuses_from_the_last_pipeline() {
    let script = r#"false | true; printf 'pipe:%s,%s scalar:%s len:%s\n' "${PIPESTATUS[@]}" "$PIPESTATUS" "${#PIPESTATUS[@]}"; set -o pipefail; false | true; printf 'pipefail:%s:%s,%s\n' "$?" "${PIPESTATUS[@]}"; true; printf 'single:%s:%s\n' "${PIPESTATUS[@]}" "$PIPESTATUS""#;
    assert_eq!(
        execute(script, &NoIo),
        Ok(("pipe:1,0 scalar:1 len:2\npipefail:1:1,0\nsingle:0:0\n".into(), 0)),
    );
}

#[test]
fn lists_supported_set_options_in_bash_formats() {
    assert_eq!(execute("set -o", &NoIo).unwrap(), (
        "braceexpand    \ton\nerrexit        \toff\nnoglob         \toff\nnoclobber      \toff\nnounset        \toff\npipefail       \toff\n".into(), 0,
    ));
    assert_eq!(execute("set +o", &NoIo).unwrap(), (
        "set -o braceexpand\nset +o errexit\nset +o noglob\nset +o noclobber\nset +o nounset\nset +o pipefail\n".into(), 0,
    ));
}

#[test]
fn set_noclobber_option_and_short_flag_follow_bash() {
    assert_eq!(
        execute("set -C; [[ $- == *C* ]]; a=$?; set +o noclobber; [[ $- == *C* ]]; b=$?; echo $a:$b", &NoIo),
        Ok(("0:1\n".into(), 0)),
    );
    assert_eq!(
        execute("set -o noclobber; [[ $- == *C* ]]; echo $?; set +o noclobber; [[ $- == *C* ]]; echo $?", &NoIo),
        Ok(("0\n1\n".into(), 0)),
    );
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_zero_parameter_uses_gateway_bash_name() {
    let script = "echo zero:$0:${#0}";
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script, "bash"])
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty());
    assert_eq!(
        execute(script, &NoIo),
        Ok((
            String::from_utf8(oracle.stdout).unwrap(),
            oracle.status.code().unwrap() as u8
        ))
    );
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_pwd() {
    let cwd = std::env::current_dir().unwrap();
    let pwd = cwd.to_str().unwrap();
    let host = WorkingDirectory(pwd.to_owned());
    for script in ["pwd", "pwd -L", "pwd -P", "pwd -LP", "pwd --"] {
        let oracle = std::process::Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .current_dir(&cwd)
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert!(oracle.stderr.is_empty(), "{script}");
        assert_eq!(
            execute(script, &host),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "{script}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_umask_modes_and_subshell_scope() {
    for script in [
        "umask 022; umask; umask -S; umask 027; umask -p; umask -pS",
        "umask 077; (umask 002; umask); umask",
        "umask 002; umask -S 027; umask",
    ] {
        let oracle = std::process::Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert_eq!(
            execute(script, &NoIo),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "{script}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_unset_function_options() {
    let host = MissingCommands;
    for script in [
        "f(){ echo function; }; f=variable; unset -v f; f; echo variable:${f-unset}",
        "f(){ echo function; }; f=variable; unset -f f; echo variable:$f; if f; then echo present; else echo removed; fi",
        "f(){ echo function; }; unset f; if f; then echo present; else echo removed; fi",
        "f(){ :; }; x=value; unset -fv f x; echo status:$?; echo $x; if f; then echo present; else echo removed; fi",
        "x=one; unset -- x; echo ${x-unset}",
    ] {
        let oracle = std::process::Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert_eq!(
            execute(script, &host),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "{script}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_command_v_lookup() {
    let host = LookupHost;
    for script in [
        "command -v echo",
        "f(){ :; }; command -v f",
        "command -v echo f grep missing; echo status:$?",
        "command -pv echo",
        "command -pv grep",
        "command -V echo",
        "command -V missing",
        "command -v missing",
    ] {
        let oracle = std::process::Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert_eq!(
            execute(script, &host),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "{script}"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_type_lookup_modes() {
    let host = LookupHost;
    for script in [
        "type -t echo",
        "f(){ :; }; type -t f",
        "type -t if",
        "type -p echo; echo status:$?",
        "type -P grep",
        "type -t missing",
    ] {
        let oracle = std::process::Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "C.UTF-8")
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert_eq!(
            execute(script, &host),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "{script}"
        );
    }
}

#[test]
#[cfg(target_os = "linux")]
fn changes_directory_within_the_workspace_and_restores_subshell_state() {
    let workspace = std::env::temp_dir().join(format!("qorkbot-cd-{}", std::process::id()));
    let subdirectory = workspace.join("sub");
    std::fs::create_dir_all(&subdirectory).unwrap();
    std::fs::create_dir(workspace.join("-")).unwrap();
    std::fs::write(subdirectory.join("value.txt"), "from-sub\n").unwrap();
    let workspace = workspace.to_str().unwrap().to_owned();
    let host = DirectoryHost { workspace: workspace.clone() };
    for script in [
        "cd sub; pwd; [[ -f value.txt ]]; cat *.txt; cd -; pwd; (cd sub); pwd",
        "cd -- -; pwd; cd -; pwd; cd -LP sub; pwd",
    ] {
        let oracle = std::process::Command::new("/bin/bash")
            .current_dir(&workspace)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", &workspace)
            .env("PWD", &workspace)
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert_eq!(
            execute(script, &host),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "{script}"
        );
    }
    assert_eq!(execute("cd ..", &host), Ok((String::new(), 1)));
    std::fs::remove_dir_all(workspace).unwrap();
}

#[test]
fn closed_and_bounded() {
    for (script, err) in [
        ("echo '", "bash_parse_error"),
        ("printf BASH_TOOL_OK\\n; uname -s", "bash_external_process_denied"),
        ("echo hi >file", "bash_write_redirect_denied"),
        ("sleep 10", "bash_external_process_denied"),
        ("while true; do :; done", "bash_resource_limit"),
        ("f(){ f; }; f", "bash_resource_limit"),
        ("echo hi &", "bash_unsupported_syntax"),
        ("cat < file", "read_denied"),
        ("echo $((1/0))", "bash_arithmetic_error"),
        ("set -x", "bash_unsupported_syntax"),
        ("f(){ shift nope; }; f", "bash_unsupported_syntax"),
        ("return", "bash_unsupported_syntax"),
        ("break", "bash_unsupported_syntax"),
        ("continue", "bash_unsupported_syntax"),
        ("for i in 1; do break 2; done", "bash_unsupported_syntax"),
        ("f(){ break; }; for i in 1; do f; done", "bash_unsupported_syntax"),
        ("printf '%65537s' x", "bash_resource_limit"),
        ("printf '%.65537s' x", "bash_resource_limit"),
        ("read -x value", "bash_unsupported_syntax"),
        ("pwd -Z", "bash_unsupported_syntax"),
        ("command grep", "bash_unsupported_syntax"),
        ("readarray -t bad-name", "bash_unsupported_syntax"),
        ("mapfile -u 1 rows", "bash_unsupported_syntax"),
    ] {
        assert_eq!(execute(script, &NoIo), Err(err), "{script}");
    }
    assert_eq!(execute("x=a", &NoIo), Ok((String::new(), 0)));
    assert_eq!(execute("echo \"$x\"", &NoIo), Ok(("\n".into(), 0)));
    let large_subject = "a".repeat(2_000);
    let large_pattern = "*a".repeat(1_000);
    assert_eq!(execute(&format!("[[ {large_subject} == {large_pattern} ]]"), &NoIo), Err("bash_resource_limit"));
}

#[test]
fn detects_only_unquoted_extglob_operators() {
    for pattern in [
        b"@(alpha|beta).txt".as_slice(),
        b"*.@(txt|log)",
        b"!(hidden)",
    ] {
        assert!(
            qorkbot_bash::has_extglob(pattern),
            "{}",
            String::from_utf8_lossy(pattern)
        );
    }
    for pattern in [
        b"\\@(alpha|beta).txt".as_slice(),
        b"[+](value)",
        b"plain.txt",
    ] {
        assert!(
            !qorkbot_bash::has_extglob(pattern),
            "{}",
            String::from_utf8_lossy(pattern)
        );
    }
}

#[test]
fn workspace_file_conditions() {
    for (script, expected) in [
        ("[[ -e file.txt ]] && echo file", "file\n"),
        ("[[ -f file.txt && -s file.txt ]] && echo nonempty", "nonempty\n"),
        ("[[ -d folder ]] && echo directory", "directory\n"),
        ("[[ -e missing ]] || echo missing", "missing\n"),
        ("[ -f file.txt ] && echo test-builtin", "test-builtin\n"),
        ("test -d folder && echo test-directory", "test-directory\n"),
        ("[ -s empty.txt ] || echo empty", "empty\n"),
    ] {
        assert_eq!(execute(script, &Files), Ok((expected.into(), 0)), "{script}");
    }
    assert_eq!(
        execute("[[ -f file.txt ]]", &NoIo),
        Err("bash_file_test_denied")
    );
    assert_eq!(
        execute("[[ -r file.txt ]]", &Files),
        Err("bash_unsupported_syntax")
    );
}

#[test]
fn exported_and_temporary_variables_reach_external_commands() {
    use std::collections::BTreeMap;

    struct EnvHost;
    impl Host for EnvHost {
        fn read(&self, _: &str) -> Result<String, &'static str> { Err("read_denied") }
        fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> { Err("glob_denied") }
        fn external_with_env(&self, argv: &[String], _: &str, env: &BTreeMap<String, String>) -> Result<(String, u8), &'static str> {
            assert_eq!(argv, ["capture"]);
            Ok((format!("{}|{}\n", env.get("QORKBOT_EXPORTED").map(String::as_str).unwrap_or("-"),
                env.get("QORKBOT_TEMP").map(String::as_str).unwrap_or("-")), 0))
        }
    }

    let script = "export QORKBOT_EXPORTED=base; QORKBOT_TEMP=once capture; capture; export -n QORKBOT_EXPORTED; capture";
    assert_eq!(execute(script, &EnvHost), Ok(("base|once\nbase|-\n-|-\n".into(), 0)));
}

#[test]
fn nounset_rejects_unbound_scalars_and_arithmetic_but_allows_defaults() {
    assert_eq!(execute("set -u; echo ${missing:-fallback}", &NoIo), Ok(("fallback\n".into(), 0)));
    assert_eq!(execute("set -u; echo $missing", &NoIo), Err("bash_unbound_variable"));
    assert_eq!(execute("set -u; echo $((missing+1))", &NoIo), Err("bash_unbound_variable"));
    assert_eq!(execute("set -o nounset; echo $missing", &NoIo), Err("bash_unbound_variable"));
    assert_eq!(execute("value=; set -u; echo $value", &NoIo), Ok(("\n".into(), 0)));
    assert_eq!(execute("set -u; set +u; echo $missing", &NoIo), Ok(("\n".into(), 0)));
    assert_eq!(execute("set -o nounset; set +o nounset; echo $missing", &NoIo), Ok(("\n".into(), 0)));
    assert_eq!(execute("set -u; items=(); echo ${items[0]}", &NoIo), Err("bash_unbound_variable"));
    assert_eq!(execute("set -u; items=(); echo ${#items[0]}", &NoIo), Ok(("0\n".into(), 0)));
    assert_eq!(execute("set -u; echo ${#missing[@]}", &NoIo), Err("bash_unbound_variable"));
}

// Test double with a single fixed executable. Production uses the denying host.
#[cfg(target_os = "linux")]
#[test]
fn external_stage_contract() {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    struct Filter;
    impl Host for Filter {
        fn read(&self, p: &str) -> Result<String, &'static str> {
            NoIo.read(p)
        }
        fn glob(&self, p: &str) -> Result<Vec<String>, &'static str> {
            NoIo.glob(p)
        }
        fn external(&self, argv: &[String], input: &str) -> Result<(String, u8), &'static str> {
            assert_eq!(argv, ["tr", "a-z", "A-Z"]);
            let mut child = Command::new("/usr/bin/tr")
                .args(["a-z", "A-Z"])
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(input.as_bytes())
                .unwrap();
            let output = child.wait_with_output().unwrap();
            Ok((
                String::from_utf8(output.stdout).unwrap(),
                output.status.code().unwrap() as u8,
            ))
        }
    }
    assert_eq!(
        execute("echo example | tr a-z A-Z", &Filter),
        Ok(("EXAMPLE\n".into(), 0))
    );
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_nullglob_expansion() {
    let host = DirectoryHost { workspace: "/workspace/bot".into() };
    let script = r#"shopt -s nullglob; set -- __qorkbot_missing_glob_7f64d9*; printf 'null-count:%s\n' "$#"; shopt -q nullglob; echo query-on:$?; shopt -u nullglob; set -- __qorkbot_missing_glob_7f64d9*; printf 'default:<%s>:%s\n' "$1" "$#""#;
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &host),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
}

#[test]
fn failglob_rejects_unmatched_patterns() {
    let host = DirectoryHost { workspace: "/workspace/bot".into() };
    assert_eq!(
        execute("shopt -s failglob; set -- __qorkbot_missing_glob_7f64d9*", &host),
        Err("bash_glob_no_match")
    );
    assert_eq!(
        execute("shopt -s nullglob failglob; set -- __qorkbot_missing_glob_7f64d9*", &host),
        Err("bash_glob_no_match")
    );
}


#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_noglob() {
    let script = r#"set -f; printf 'word:<%s>\n' item{a,b} *.txt; [[ $- == *f* ]]; echo enabled:$?; set +f; [[ $- == *f* ]]; echo disabled:$?"#;
    let oracle = std::process::Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &NoIo),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
}


struct DotglobHost;
impl Host for DotglobHost {
    fn read(&self, _: &str) -> Result<String, &'static str> { Err("read_denied") }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Ok(vec!["visible.txt".into()])
    }
    fn glob_dotglob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Ok(vec![".hidden".into(), "visible.txt".into()])
    }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([("PWD".into(), "/workspace/bot".into())])
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_dotglob() {
    use std::{fs, process::Command, time::SystemTime};

    let unique = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let workspace = std::env::temp_dir().join(format!("qorkbot-dotglob-{unique}"));
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join(".hidden"), "hidden").unwrap();
    fs::write(workspace.join("visible.txt"), "visible").unwrap();
    let script = "printf 'default:<%s>\n' *; shopt -s dotglob; printf 'dot:<%s>\n' *; shopt -q dotglob; echo enabled:$?; shopt -u dotglob; printf 'reset:<%s>\n' *";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &DotglobHost),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
    fs::remove_dir_all(workspace).unwrap();
}

struct GlobstarHost;
impl Host for GlobstarHost {
    fn read(&self, _: &str) -> Result<String, &'static str> { Err("read_denied") }
    fn glob(&self, pattern: &str) -> Result<Vec<String>, &'static str> {
        match pattern {
            "*/leaf.txt" => Ok(vec!["sub/leaf.txt".into()]),
            "**/leaf.txt" => Ok(vec!["leaf.txt".into(), "sub/deep/leaf.txt".into(), "sub/leaf.txt".into()]),
            _ => Err("glob_denied"),
        }
    }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([("PWD".into(), "/workspace/bot".into())])
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_globstar() {
    use std::{fs, process::Command, time::SystemTime};

    let unique = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let workspace = std::env::temp_dir().join(format!("qorkbot-globstar-{unique}"));
    fs::create_dir_all(workspace.join("sub/deep")).unwrap();
    fs::write(workspace.join("leaf.txt"), "root").unwrap();
    fs::write(workspace.join("sub/leaf.txt"), "one").unwrap();
    fs::write(workspace.join("sub/deep/leaf.txt"), "two").unwrap();
    let script = "printf 'default:<%s>\\n' **/leaf.txt; shopt -s globstar; printf 'recursive:<%s>\\n' **/leaf.txt; shopt -q globstar; echo enabled:$?; shopt -u globstar; printf 'reset:<%s>\\n' **/leaf.txt";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    let actual = execute(script, &GlobstarHost);
    assert_eq!(
        actual,
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
    fs::remove_dir_all(workspace).unwrap();
}

struct NocaseglobHost;
impl Host for NocaseglobHost {
    fn read(&self, _: &str) -> Result<String, &'static str> { Err("read_denied") }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> {
        Ok(vec!["hello.txt".into()])
    }
    fn glob_with_options(
        &self,
        _: &str,
        options: qorkbot_bash::GlobOptions,
    ) -> Result<Vec<String>, &'static str> {
        if options.nocase {
            Ok(vec!["HELLO.TXT".into(), "hello.txt".into()])
        } else {
            Ok(vec!["hello.txt".into()])
        }
    }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([("PWD".into(), "/workspace/bot".into())])
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_nocaseglob() {
    use std::{fs, process::Command, time::SystemTime};

    let unique = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let workspace = std::env::temp_dir().join(format!("qorkbot-nocaseglob-{unique}"));
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join("HELLO.TXT"), "upper").unwrap();
    fs::write(workspace.join("hello.txt"), "lower").unwrap();
    let script = "printf 'default:<%s>\\n' *.txt; shopt -s nocaseglob; printf 'nocase:<%s>\\n' *.txt; shopt -q nocaseglob; echo enabled:$?; shopt -u nocaseglob; printf 'reset:<%s>\\n' *.txt";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &NocaseglobHost),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
    fs::remove_dir_all(workspace).unwrap();
}

struct TildeHost;
impl Host for TildeHost {
    fn read(&self, _: &str) -> Result<String, &'static str> { Err("read_denied") }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> { Err("glob_denied") }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([
            ("HOME".into(), "/workspace/bot".into()),
            ("PWD".into(), "/workspace/bot".into()),
            ("USER".into(), "tester".into()),
        ])
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_leading_tilde_expansion() {
    use std::{fs, process::Command, time::SystemTime};

    let unique = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let workspace = std::env::temp_dir().join(format!("qorkbot-tilde-{unique}"));
    fs::create_dir(&workspace).unwrap();
    let script = "printf 'home:<%s>\\n' ~; printf 'path:<%s>\\n' ~/file.txt; printf 'quoted:<%s>\\n' ~\"$USER\"";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", "/workspace/bot")
        .env("USER", "tester")
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &TildeHost),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_assignment_tilde_expansion() {
    use std::{fs, process::Command, time::SystemTime};

    let unique = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let workspace = std::env::temp_dir().join(format!("qorkbot-assignment-tilde-{unique}"));
    fs::create_dir(&workspace).unwrap();
    let script = "FILE=~/file.txt; PATH=~/bin:~/sbin; printf 'file:<%s>\\n' \"$FILE\"; printf 'path:<%s>\\n' \"$PATH\"; USER=tester; MIXED=~\"$USER\"; printf 'mixed:<%s>\\n' \"$MIXED\"; PWD=$HOME/current; OLDPWD=$HOME/previous; printf 'dirs:<%s>:<%s>\\n' ~+ ~-; DIRS=~+/bin:~-/bin; printf 'dirs-assignment:<%s>\\n' \"$DIRS\"";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", "/workspace/bot")
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &TildeHost),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
    fs::remove_dir_all(workspace).unwrap();
}

struct NocasematchHost;
impl Host for NocasematchHost {
    fn read(&self, _: &str) -> Result<String, &'static str> { Err("read_denied") }
    fn glob(&self, _: &str) -> Result<Vec<String>, &'static str> { Err("glob_denied") }
    fn environment(&self) -> std::collections::BTreeMap<String, String> {
        std::collections::BTreeMap::from([("PWD".into(), "/workspace/bot".into())])
    }
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_nocasematch() {
    use std::{fs, process::Command, time::SystemTime};

    let unique = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let workspace = std::env::temp_dir().join(format!("qorkbot-nocasematch-{unique}"));
    fs::create_dir(&workspace).unwrap();
    let script = "value=abcABC; shopt -s nocasematch; if [[ AbC == aBc ]]; then echo equal; fi; if [[ AbC =~ a.c ]]; then echo regex; fi; case aBc in ABC) echo case;; esac; echo replace:${value/ABC/X}; shopt -q nocasematch; echo enabled:$?; shopt -u nocasematch; if [[ AbC == aBc ]]; then echo wrong; else echo reset; fi";
    let oracle = Command::new("/bin/bash")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .args(["--noprofile", "--norc", "-c", script])
        .current_dir(&workspace)
        .output()
        .unwrap();
    assert!(oracle.stderr.is_empty(), "{}", String::from_utf8_lossy(&oracle.stderr));
    assert_eq!(
        execute(script, &NocasematchHost),
        Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8))
    );
    fs::remove_dir_all(workspace).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn compare_gnu_type_default_and_option_forms() {
    use std::process::Command;

    for script in [
        "type echo; type if; type -t echo; type -- printf",
        "helper() { echo ready; }; type helper",
        "type",
    ] {
        let oracle = Command::new("/bin/bash")
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .args(["--noprofile", "--norc", "-c", script])
            .output()
            .unwrap();
        assert_eq!(oracle.status.code(), Some(0));
        assert_eq!(
            execute(script, &NoIo),
            Ok((String::from_utf8(oracle.stdout).unwrap(), oracle.status.code().unwrap() as u8)),
            "script: {script}",
        );
    }
}
