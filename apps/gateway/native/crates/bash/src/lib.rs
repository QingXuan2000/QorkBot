extern crate alloc;
mod arithmetic_omp;
mod brace;
#[allow(dead_code, unused_imports)]
pub mod bash {
    pub mod syntax;
}

mod glob;
mod getopts;
mod mapfile;
mod omp_pattern;
mod printf_float;
mod umask;
use bash::syntax::*;
use grep_matcher::{Captures, Matcher};
pub use glob::{has_extglob, pathname_matches, pathname_matches_with_options};
use std::collections::{BTreeMap, BTreeSet};

type Result<T> = std::result::Result<T, &'static str>;
const LIMIT: usize = 65536;
const MAX_ARRAY_ELEMENTS: usize = 1024;
const UNSUPPORTED: &str = "bash_unsupported_syntax";
const RESOURCE: &str = "bash_resource_limit";

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct GlobOptions {
    pub extglob: bool,
    pub dotglob: bool,
    pub nocase: bool,
}

/// Only the enclosing Engine supplies workspace operations.
pub trait Host {
    fn checkpoint(&self) -> Result<()> {
        Ok(())
    }
    fn read(&self, path: &str) -> Result<String>;
    fn file_test(&self, _path: &str, _test: FileTest) -> Result<bool> {
        Err("bash_file_test_denied")
    }
    fn glob(&self, pattern: &str) -> Result<Vec<String>>;
    fn glob_extglob(&self, pattern: &str) -> Result<Vec<String>> {
        self.glob(pattern)
    }
    fn glob_dotglob(&self, pattern: &str) -> Result<Vec<String>> {
        self.glob(pattern)
    }
    fn glob_extglob_dotglob(&self, pattern: &str) -> Result<Vec<String>> {
        self.glob_extglob(pattern)
    }
    fn glob_with_options(&self, pattern: &str, options: GlobOptions) -> Result<Vec<String>> {
        if options.nocase {
            return Err("bash_glob_option_unsupported");
        }
        match (options.extglob, options.dotglob) {
            (true, true) => self.glob_extglob_dotglob(pattern),
            (true, false) => self.glob_extglob(pattern),
            (false, true) => self.glob_dotglob(pattern),
            (false, false) => self.glob(pattern),
        }
    }
    fn redirect(&self, _path: &str, _append: bool) -> Result<Box<dyn std::io::Write>> {
        Err("bash_write_redirect_denied")
    }
    fn redirect_with_options(
        &self,
        path: &str,
        append: bool,
        noclobber: bool,
        force: bool,
        _umask: u32,
    ) -> Result<Box<dyn std::io::Write>> {
        if noclobber && !append && !force {
            return Err("bash_noclobber_unsupported");
        }
        self.redirect(path, append)
    }
    fn environment(&self) -> BTreeMap<String, String> {
        BTreeMap::new()
    }
    fn external(&self, _argv: &[String], _stdin: &str) -> Result<(String, u8)> {
        Err("bash_external_process_denied")
    }
    fn external_with_env(
        &self, argv: &[String], stdin: &str, _environment: &BTreeMap<String, String>,
    ) -> Result<(String, u8)> {
        self.external(argv, stdin)
    }
    fn external_with_env_and_path(
        &self,
        argv: &[String],
        stdin: &str,
        environment: &BTreeMap<String, String>,
        _search_path: &str,
    ) -> Result<(String, u8)> {
        self.external_with_env(argv, stdin, environment)
    }
    fn external_with_env_and_path_at(
        &self,
        argv: &[String],
        stdin: &str,
        environment: &BTreeMap<String, String>,
        search_path: &str,
        _cwd: &str,
        _umask: u32,
    ) -> Result<(String, u8)> {
        self.external_with_env_and_path(argv, stdin, environment, search_path)
    }
    fn resolve_external(&self, _name: &str, _path: &str) -> Result<Option<String>> {
        Ok(None)
    }
    fn resolve_external_at(&self, name: &str, path: &str, _cwd: &str) -> Result<Option<String>> {
        self.resolve_external(name, path)
    }
    fn diagnostic(&self, _message: &str) -> Result<()> {
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FileTest {
    Exists,
    RegularFile,
    Directory,
    NonEmpty,
}

#[derive(Clone, Default)]
struct SavedBinding {
    scalar: Option<String>,
    array: Option<Vec<Option<String>>>,
    exported: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum LoopControl {
    Break(u32),
    Continue(u32),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum LoopAction {
    Break,
    Continue,
    Propagate,
}

#[derive(Clone, Default)]
struct State {
    vars: BTreeMap<String, String>,
    exported: BTreeSet<String>,
    arrays: BTreeMap<String, Vec<Option<String>>>,
    // Store function source rather than borrowed AST nodes so a function
    // loaded with `source` can outlive the temporary parse tree.
    funcs: BTreeMap<String, String>,
    // Dynamic source stack exposed by BASH_SOURCE, with defining source
    // retained for functions after a sourced file returns.
    function_sources: BTreeMap<String, String>,
    function_body_first_lines: BTreeMap<String, u32>,
    source_frames: Vec<String>,
    function_frames: Vec<Option<String>>,
    // OMP's call stack stores arguments per frame for BASH_ARGC/BASH_ARGV.
    // Keep the same invocation-local model and expose it only under extdebug.
    argument_frames: Vec<Option<Vec<String>>>,
    argument_base: Option<Vec<String>>,
    call_lines: Vec<u32>,
    line_source: Vec<u8>,
    line_base: u32,
    current_line: u32,
    args: Vec<String>,
    locals: Vec<BTreeMap<String, SavedBinding>>,
    status: u8,
    umask: u32,
    pipe_statuses: Vec<u8>,
    exit: bool,
    returning: bool,
    source_depth: usize,
    eval_depth: usize,
    loop_depth: usize,
    loop_control: Option<LoopControl>,
    stdin_offset: usize,
    sourcepath: bool,
    extglob: bool,
    nullglob: bool,
    failglob: bool,
    dotglob: bool,
    nocaseglob: bool,
    globstar: bool,
    noglob: bool,
    noclobber: bool,
    braceexpand: bool,
    pipefail: bool,
    nounset: bool,
    errexit: bool,
    inherit_errexit: bool,
    extdebug: bool,
    nocasematch: bool,
    getopts: getopts::Cursor,
    cwd: String,
}
struct Run<'h> {
    host: &'h dyn Host,
    workspace_root: String,
    remaining: usize,
    bytes: usize,
    depth: usize,
    substitution_status: Option<u8>,
    errexit_suppression: usize,
}

fn text(b: &[u8]) -> Result<&str> {
    std::str::from_utf8(b).map_err(|_| "bash_invalid_utf8")
}

fn printf_escape(input: &str, for_b: bool) -> Result<(String, usize, bool)> {
    let bytes = input.as_bytes();
    let Some(&first) = bytes.first() else {
        return Ok(("\\".to_owned(), 0, false));
    };
    let mut used = 1;
    let value = match first {
        b'a' => "\x07".to_owned(),
        b'b' => "\x08".to_owned(),
        b'e' | b'E' => "\x1b".to_owned(),
        b'f' => "\x0c".to_owned(),
        b'n' => "\n".to_owned(),
        b'r' => "\r".to_owned(),
        b't' => "\t".to_owned(),
        b'v' => "\x0b".to_owned(),
        b'0'..=b'7' => {
            let mut number = u32::from(first - b'0');
            let mut remaining = 2 + usize::from(first == b'0' && for_b);
            while remaining > 0 {
                let Some(&digit) = bytes.get(used) else { break };
                if !(b'0'..=b'7').contains(&digit) {
                    break;
                }
                number = number * 8 + u32::from(digit - b'0');
                used += 1;
                remaining -= 1;
            }
            let byte = (number & 0xff) as u8;
            if byte > 0x7f {
                return Err("bash_invalid_utf8");
            }
            char::from(byte).to_string()
        }
        b'x' | b'u' | b'U' => {
            let max_digits = match first {
                b'x' => 2,
                b'u' => 4,
                _ => 8,
            };
            let mut number = 0u32;
            let mut count = 0;
            while count < max_digits {
                let Some(&digit) = bytes.get(used) else { break };
                let Some(hex) = hex_digit(digit) else { break };
                number = number.checked_mul(16).and_then(|n| n.checked_add(u32::from(hex)))
                    .ok_or(UNSUPPORTED)?;
                used += 1;
                count += 1;
            }
            if count == 0 {
                return Ok(("\\".to_owned(), 0, false));
            }
            if first == b'x' {
                if number > 0x7f {
                    return Err("bash_invalid_utf8");
                }
                char::from(number as u8).to_string()
            } else {
                char::from_u32(number).ok_or("bash_invalid_utf8")?.to_string()
            }
        }
        b'\\' => "\\".to_owned(),
        b'\'' | b'"' | b'?' if !for_b => char::from(first).to_string(),
        b'c' if for_b => return Ok((String::new(), 1, true)),
        _ => return Ok(("\\".to_owned(), 0, false)),
    };
    Ok((value, used, false))
}

fn is_shell_builtin(name: &str) -> bool {
    matches!(name, ":" | "true" | "false" | "exit" | "return" | "break" | "continue"
        | "echo" | "printf" | "read" | "cat" | "wc" | "pwd" | "test" | "[" | "unset" | "shift"
        | "set" | "export" | "shopt" | "local" | "getopts" | "mapfile" | "readarray" | "command" | "type" | "cd" | "umask" | "source" | "." | "eval" | "let")
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn expand_printf_b(value: &str) -> Result<(String, bool)> {
    let mut expanded = String::new();
    let mut index = 0;
    let mut stop = false;
    while index < value.len() {
        let rest = &value[index..];
        if !rest.starts_with('\\') {
            let character = rest.chars().next().ok_or(UNSUPPORTED)?;
            expanded.push(character);
            index += character.len_utf8();
        } else {
            let (decoded, used, stop_here) = printf_escape(&rest[1..], true)?;
            expanded.push_str(&decoded);
            index += 1 + used;
            if stop_here {
                stop = true;
                break;
            }
        }
        if expanded.len() > LIMIT {
            return Err(RESOURCE);
        }
    }
    Ok((expanded, stop))
}

fn expand_echo_escapes(value: &str) -> Result<(String, bool)> {
    let mut expanded = String::new();
    let mut index = 0;
    while index < value.len() {
        let rest = &value[index..];
        if !rest.starts_with('\\') {
            let character = rest.chars().next().ok_or(UNSUPPORTED)?;
            expanded.push(character);
            index += character.len_utf8();
        } else if rest.as_bytes().get(1).is_some_and(|byte| (b'1'..=b'7').contains(byte)) {
            // Bash echo recognizes octal escapes only when they start with \0.
            expanded.push('\\');
            index += 1;
        } else {
            let (decoded, used, stop_here) = printf_escape(&rest[1..], true)?;
            expanded.push_str(&decoded);
            index += 1 + used;
            if stop_here {
                return Ok((expanded, true));
            }
        }
        if expanded.len() > LIMIT {
            return Err(RESOURCE);
        }
    }
    Ok((expanded, false))
}

/// Reusable shell quoting adapted from OMP's `bash/vm/quote.rs`.
/// The engine accepts UTF-8 text, so invalid-byte octal quoting is unnecessary.
fn quote_for_printf(value: &str, force_single: bool) -> String {
    let needs_ansi = value.chars().any(char::is_control);
    if needs_ansi {
        let mut quoted = String::from("$'");
        for character in value.chars() {
            match character {
                '\u{1b}' => quoted.push_str("\\E"),
                '\u{7}' => quoted.push_str("\\a"),
                '\u{8}' => quoted.push_str("\\b"),
                '\u{c}' => quoted.push_str("\\f"),
                '\n' => quoted.push_str("\\n"),
                '\r' => quoted.push_str("\\r"),
                '\t' => quoted.push_str("\\t"),
                '\u{b}' => quoted.push_str("\\v"),
                '\\' => quoted.push_str("\\\\"),
                '\'' => quoted.push_str("\\'"),
                character if character.is_control() => {
                    use std::fmt::Write as _;
                    let mut encoded = [0; 4];
                    for byte in character.encode_utf8(&mut encoded).bytes() {
                        let _ = write!(quoted, "\\{:03o}", byte);
                    }
                }
                character => quoted.push(character),
            }
        }
        quoted.push('\'');
        return quoted;
    }

    if value.is_empty() {
        return "''".to_owned();
    }
    if force_single {
        let mut quoted = String::with_capacity(value.len() + 8);
        quoted.push('\'');
        for character in value.chars() {
            if character == '\'' {
                quoted.push_str("'\\''");
            } else {
                quoted.push(character);
            }
        }
        quoted.push('\'');
        return quoted;
    }
    let mut quoted = String::with_capacity(value.len() + 8);
    for character in value.chars() {
        if character.is_ascii_alphanumeric()
            || matches!(
                character,
                '_' | '@' | '%' | '+' | '=' | ':' | ',' | '.' | '/' | '-'
            )
            || !character.is_ascii()
        {
            quoted.push(character);
        } else {
            quoted.push('\\');
            quoted.push(character);
        }
    }
    quoted
}

fn read_chars(line: &str, raw: bool) -> Vec<(char, bool)> {
    let mut chars = line.chars().peekable();
    let mut result = Vec::new();
    while let Some(c) = chars.next() {
        if !raw && c == '\\' {
            if let Some(next) = chars.next() {
                result.push((next, true));
                continue;
            }
        }
        result.push((c, false));
    }
    result
}

fn consume_read_input(
    input: &str,
    offset: &mut usize,
    raw: bool,
    delimiter: Option<char>,
    char_limit: Option<usize>,
) -> (String, bool) {
    let mut line = String::new();
    let mut count = 0;
    if char_limit == Some(0) {
        return (line, true);
    }
    while *offset < input.len() {
        let rest = &input[*offset..];
        let c = rest.chars().next().expect("offset is within input");
        let c_len = c.len_utf8();
        if !raw && c == '\\' {
            if let Some(next) = rest[c_len..].chars().next() {
                let next_len = next.len_utf8();
                *offset += c_len + next_len;
                if next == '\n' || next == '\0' {
                    continue;
                }
                line.push(c);
                line.push(next);
                count += 1;
            } else {
                line.push(c);
                *offset += c_len;
                count += 1;
            }
        } else {
            *offset += c_len;
            if delimiter == Some(c) {
                return (line, true);
            }
            if c != '\0' {
                line.push(c);
                count += 1;
            }
        }
        if char_limit.is_some_and(|limit| count >= limit) {
            return (line, true);
        }
    }
    (line, false)
}

fn read_fields(line: &str, count: usize, ifs: &str, raw: bool) -> Vec<String> {
    let chars = read_chars(line, raw);
    if count == 0 {
        return Vec::new();
    }
    let is_ifs = |(c, escaped): &(char, bool)| !escaped && ifs.contains(*c);
    let is_ifs_whitespace = |(c, escaped): &(char, bool)| {
        !escaped && (*c == ' ' || *c == '\t' || *c == '\n') && ifs.contains(*c)
    };
    let mut start = 0;
    while chars.get(start).is_some_and(is_ifs_whitespace) {
        start += 1;
    }
    let mut result = Vec::with_capacity(count);
    for index in 0..count {
        let mut end = start;
        if index + 1 < count {
            while end < chars.len() && !is_ifs(&chars[end]) {
                end += 1;
            }
            result.push(chars[start..end].iter().map(|(c, _)| c).collect());
            if end < chars.len() {
                end += 1;
                while chars.get(end).is_some_and(is_ifs_whitespace) {
                    end += 1;
                }
            }
            start = end;
        } else {
            while start < chars.len() && is_ifs_whitespace(&chars[start]) {
                start += 1;
            }
            let mut tail = chars[start..].to_vec();
            while tail.last().is_some_and(is_ifs_whitespace) {
                tail.pop();
            }
            result.push(tail.iter().map(|(c, _)| c).collect());
        }
    }
    result
}

fn read_all_fields(line: &str, ifs: &str, raw: bool) -> Vec<String> {
    let chars = read_chars(line, raw);
    let is_ifs_whitespace = |(c, escaped): &(char, bool)| {
        !escaped && (*c == ' ' || *c == '\t' || *c == '\n') && ifs.contains(*c)
    };
    let mut fields = Vec::new();
    let mut field = String::new();
    let mut index = 0;
    while chars.get(index).is_some_and(|c| is_ifs_whitespace(c)) {
        index += 1;
    }
    while let Some(&(c, escaped)) = chars.get(index) {
        if !escaped && ifs.contains(c) {
            if is_ifs_whitespace(&(c, escaped)) {
                if !field.is_empty() {
                    fields.push(std::mem::take(&mut field));
                }
                index += 1;
                while chars.get(index).is_some_and(|c| is_ifs_whitespace(c)) {
                    index += 1;
                }
            } else {
                fields.push(std::mem::take(&mut field));
                index += 1;
                while chars.get(index).is_some_and(|c| is_ifs_whitespace(c)) {
                    index += 1;
                }
            }
        } else {
            field.push(c);
            index += 1;
        }
    }
    if !field.is_empty() {
        fields.push(field);
    }
    fields
}
fn split_shell_fields(value: &str, ifs: &str) -> Vec<String> {
    if value.is_empty() {
        return Vec::new();
    }
    if ifs.is_empty() {
        return vec![value.to_owned()];
    }
    let is_ifs_whitespace = |character: char| {
        matches!(character, ' ' | '\t' | '\n') && ifs.contains(character)
    };
    let mut fields = Vec::new();
    let mut field = String::new();
    let mut have = false;
    let mut pending_whitespace = false;
    for character in value.chars() {
        if is_ifs_whitespace(character) {
            if have {
                pending_whitespace = true;
            }
        } else if ifs.contains(character) {
            fields.push(std::mem::take(&mut field));
            have = false;
            pending_whitespace = false;
        } else {
            if pending_whitespace {
                fields.push(std::mem::take(&mut field));
                pending_whitespace = false;
            }
            field.push(character);
            have = true;
        }
    }
    if pending_whitespace || have {
        fields.push(field);
    }
    fields
}

fn push(out: &mut String, s: &str) -> Result<()> {
    if out.len() + s.len() > LIMIT {
        return Err(RESOURCE);
    }
    out.push_str(s);
    Ok(())
}
pub fn execute(source: &str, host: &dyn Host) -> Result<(String, u8)> {
    if source.len() > 8192 || source.contains('\0') || source.trim().is_empty() {
        return Err("bash_invalid_command");
    }
    host.checkpoint()?;
    let environment = host.environment();
    let workspace_root = environment.get("PWD").cloned().unwrap_or_default();
    // Keep extglob groups intact in the AST; runtime `shopt` state controls
    // matching in case/parameter contexts. [[ ]] always enables extglob as Bash does.
    let prog = parse_all(source.as_bytes(), Features::EXTGLOB).map_err(|_| "bash_parse_error")?;
    let mut run = Run {
        host,
        workspace_root,
        remaining: 4096,
        bytes: 2 * 1024 * 1024,
        depth: 0,
        substitution_status: None,
        errexit_suppression: 0,
    };
    let mut state = State { braceexpand: true, sourcepath: true, pipe_statuses: vec![0], umask: 0o022, ..State::default() };
    let mut environment_bytes = 0usize;
    for (name, value) in environment {
        let bytes = name.as_bytes();
        if bytes.is_empty() || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
            || !bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
            || value.contains('\0') {
            return Err(UNSUPPORTED);
        }
        environment_bytes = environment_bytes.saturating_add(name.len()).saturating_add(value.len());
        if environment_bytes > LIMIT { return Err(RESOURCE); }
        state.exported.insert(name.clone());
        state.vars.insert(name, value);
    }
    let mut out = String::new();
    for unit in &prog.commands {
        set_line_context(&mut state, unit.span.slice(source.as_bytes()), unit.line);
        run.list(&mut state, unit.list(), "", &mut out)?;
        if state.exit {
            break;
        }
    }
    host.checkpoint()?;
    Ok((out, state.status))
}

fn set_line_context(state: &mut State, source: &[u8], base: u32) {
    state.line_source.clear();
    state.line_source.extend_from_slice(source);
    state.line_base = base;
    state.current_line = base;
}

impl Run<'_> {
    fn workspace_path(&self, s: &State, path: &str) -> Result<String> {
        if path.is_empty() || path.len() > 4096 || path.contains('\0') {
            return Err("path_denied");
        }
        let workspace = self.workspace_root.as_str();
        let (base, path) = if path.starts_with('/') {
            if path == workspace {
                (Vec::new(), "")
            } else if !workspace.is_empty() {
                let prefix = format!("{workspace}/");
                (Vec::new(), path.strip_prefix(&prefix).ok_or("path_denied")?)
            } else {
                return Err("path_denied");
            }
        } else {
            (s.cwd.split('/').filter(|part| !part.is_empty()).collect(), path)
        };
        let mut parts = base;
        for part in path.split('/') {
            match part {
                "" | "." => {}
                ".." => { parts.pop().ok_or("path_denied")?; }
                value => parts.push(value),
            }
        }
        let resolved = parts.join("/");
        if resolved.is_empty() { Ok(".".into()) } else { Ok(resolved) }
    }

    fn logical_pwd(&self, s: &State) -> Result<String> {
        let workspace = if self.workspace_root.is_empty() { return Err("bash_pwd_unavailable"); }
            else { self.workspace_root.clone() };
        if s.cwd.is_empty() { Ok(workspace) } else { Ok(format!("{workspace}/{}", s.cwd)) }
    }

    fn take_loop_action(&self, s: &mut State) -> Option<LoopAction> {
        let control = s.loop_control.take()?;
        let (levels, action) = match control {
            LoopControl::Break(levels) => (levels, LoopAction::Break),
            LoopControl::Continue(levels) => (levels, LoopAction::Continue),
        };
        if levels <= 1 {
            Some(action)
        } else {
            s.loop_control = Some(match action {
                LoopAction::Break => LoopControl::Break(levels - 1),
                LoopAction::Continue => LoopControl::Continue(levels - 1),
                LoopAction::Propagate => unreachable!(),
            });
            Some(LoopAction::Propagate)
        }
    }

    fn tick(&mut self) -> Result<()> {
        self.host.checkpoint()?;
        self.remaining = self.remaining.checked_sub(1).ok_or(RESOURCE)?;
        Ok(())
    }
    fn charge(&mut self, n: usize) -> Result<()> {
        self.bytes = self.bytes.checked_sub(n).ok_or(RESOURCE)?;
        Ok(())
    }
    fn condition<'a>(&mut self, state: &mut State, expression: CondExpr<'a>) -> Result<bool> {
        match expression.get() {
            Cond::Word(word) => Ok(!self.scalar(state, word)?.is_empty()),
            Cond::Not(inner) => Ok(!self.condition(state, inner)?),
            Cond::Group(inner) => self.condition(state, inner),
            Cond::And(left, right) => {
                if !self.condition(state, left)? { return Ok(false); }
                self.condition(state, right)
            }
            Cond::Or(left, right) => {
                if self.condition(state, left)? { return Ok(true); }
                self.condition(state, right)
            }
            Cond::Unary { op, arg } => {
                let value = self.scalar(state, arg)?;
                match op {
                    b"-n" => Ok(!value.is_empty()),
                    b"-z" => Ok(value.is_empty()),
                    b"-v" => Self::variable_is_set(state, &value),
                    b"-e" => self.host.file_test(&self.workspace_path(state, &value)?, FileTest::Exists),
                    b"-f" => self.host.file_test(&self.workspace_path(state, &value)?, FileTest::RegularFile),
                    b"-d" => self.host.file_test(&self.workspace_path(state, &value)?, FileTest::Directory),
                    b"-s" => self.host.file_test(&self.workspace_path(state, &value)?, FileTest::NonEmpty),
                    _ => Err(UNSUPPORTED),
                }
            }
            Cond::Binary { op, lhs, rhs } => {
                let left = self.scalar(state, lhs)?;
                if op == b"=~" {
                    let pattern = self.regex_scalar(state, rhs)?;
                    if pattern.len() > 8192 || pattern.len().saturating_mul(left.len().max(1)) > 2_000_000 {
                        return Err(RESOURCE);
                    }
                    let matcher = grep_regex::RegexMatcherBuilder::new()
                        .case_insensitive(state.nocasematch)
                        .build(&pattern)
                        .map_err(|_| UNSUPPORTED)?;
                    let mut captures = matcher.new_captures().map_err(|_| RESOURCE)?;
                    if matcher.captures(left.as_bytes(), &mut captures).map_err(|_| RESOURCE)? {
                        let values = (0..captures.len())
                            .map(|index| captures.get(index)
                                .map(|matched| String::from_utf8_lossy(&left.as_bytes()[matched.start()..matched.end()]).into_owned())
                                .unwrap_or_default())
                            .map(Some)
                            .collect();
                        state.vars.remove("BASH_REMATCH");
                        state.arrays.insert("BASH_REMATCH".into(), values);
                        return Ok(true);
                    }
                    state.vars.remove("BASH_REMATCH");
                    state.arrays.insert("BASH_REMATCH".into(), Vec::new());
                    return Ok(false);
                }
                if matches!(op, b"=" | b"==" | b"!=") {
                    let right = self.pattern_scalar(state, rhs)?;
                    let matched = glob::pattern_matches_with_options(
                        right.as_bytes(), left.as_bytes(), true, state.nocasematch,
                    ).ok_or(RESOURCE)?;
                    return Ok(if op == b"!=" { !matched } else { matched });
                }
                let right = self.scalar(state, rhs)?;
                match op {
                    b"<" => Ok(left < right),
                    b">" => Ok(left > right),
                    b"-eq" | b"-ne" | b"-lt" | b"-le" | b"-gt" | b"-ge" => {
                        let a = left.parse::<i64>().map_err(|_| UNSUPPORTED)?;
                        let b = right.parse::<i64>().map_err(|_| UNSUPPORTED)?;
                        Ok(match op {
                            b"-eq" => a == b,
                            b"-ne" => a != b,
                            b"-lt" => a < b,
                            b"-le" => a <= b,
                            b"-gt" => a > b,
                            _ => a >= b,
                        })
                    }
                    _ => Err(UNSUPPORTED),
                }
            }
        }
    }

    fn is_valid_variable_name(name: &str) -> bool {
        let bytes = name.as_bytes();
        !bytes.is_empty()
            && (bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
            && bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
    }

    fn variable_is_set(state: &mut State, target: &str) -> Result<bool> {
        if let Some(open) = target.find('[') {
            if !target.ends_with(']') || target[open + 1..target.len() - 1].contains('[') {
                return Err(UNSUPPORTED);
            }
            let name = &target[..open];
            let subscript = &target[open + 1..target.len() - 1];
            if !Self::is_valid_variable_name(name) || subscript.is_empty() {
                return Err(UNSUPPORTED);
            }
            let Some(array) = state.arrays.get(name) else { return Ok(false) };
            if matches!(subscript, "@" | "*") {
                return Ok(array.iter().any(Option::is_some));
            }
            let index = arithmetic_omp::evaluate_with_options(subscript, &mut state.vars, &mut state.arrays, state.nounset)?;
            let Ok(index) = usize::try_from(index) else { return Ok(false) };
            return Ok(state.arrays.get(name).and_then(|array| array.get(index)).is_some_and(Option::is_some));
        }
        if !Self::is_valid_variable_name(target) {
            return Err(UNSUPPORTED);
        }
        Ok(state.vars.contains_key(target))
    }

    fn list<'a>(
        &mut self,
        s: &mut State,
        list: List<'a>,
        input: &str,
        out: &mut String,
    ) -> Result<()> {
        for item in list.items().iter() {
            if matches!(item.sep(), Sep::Amp | Sep::Disown) {
                return Err(UNSUPPORTED);
            }
            let chain = item.and_or();
            let mut rest = chain.rest();
            self.pipe(s, chain.first(), input, out, rest.len() > 0)?;
            while let Some((op, p)) = rest.next() {
                if s.exit || s.returning || s.loop_control.is_some() {
                    break;
                }
                if (op == AndOrOp::And) == (s.status == 0) {
                    self.pipe(s, p, input, out, rest.len() > 0)?
                }
            }
            if s.exit || s.returning || s.loop_control.is_some() {
                break;
            }
        }
        Ok(())
    }

    fn eval_source(
        &mut self,
        s: &mut State,
        source: &str,
        input: &str,
        out: &mut String,
    ) -> Result<()> {
        if s.eval_depth >= 24 || source.len() > 64 * 1024 || source.contains('\0') {
            return Err(RESOURCE);
        }
        self.charge(source.len())?;
        let program = parse_all(source.as_bytes(), Features::EXTGLOB)
            .map_err(|_| "bash_parse_error")?;
        s.eval_depth += 1;
        let caller_line = s.current_line;
        let previous_line_source = std::mem::take(&mut s.line_source);
        let previous_line_base = s.line_base;
        let previous_current_line = s.current_line;
        let result = (|| {
            for unit in &program.commands {
                set_line_context(
                    s,
                    unit.span.slice(source.as_bytes()),
                    caller_line.saturating_sub(1).saturating_add(unit.line),
                );
                self.list(s, unit.list(), input, out)?;
                if s.exit || s.returning || s.loop_control.is_some() {
                    break;
                }
            }
            Ok(())
        })();
        s.eval_depth -= 1;
        s.line_source = previous_line_source;
        s.line_base = previous_line_base;
        s.current_line = previous_current_line;
        result
    }

    fn list_suppressing_errexit<'a>(
        &mut self,
        s: &mut State,
        list: List<'a>,
        input: &str,
        out: &mut String,
    ) -> Result<()> {
        self.errexit_suppression += 1;
        let result = self.list(s, list, input, out);
        self.errexit_suppression -= 1;
        result
    }

    fn pipe<'a>(
        &mut self,
        s: &mut State,
        p: Pipeline<'a>,
        input: &str,
        out: &mut String,
        errexit_exempt: bool,
    ) -> Result<()> {
        if p.time().is_some() {
            return Err(UNSUPPORTED);
        }
        let multi = p.stages().len() > 1;
        let mut buf = input.to_owned();
        let mut code = 0;
        let mut stage_codes = Vec::new();
        for (index, c) in p.stages().iter().enumerate() {
            let mut next = String::new();
            let suppress_stage_errexit = errexit_exempt || p.bang() || index + 1 < p.stages().len();
            if suppress_stage_errexit { self.errexit_suppression += 1; }
            let stage_result;
            if multi {
                let mut child = s.clone();
                child.stdin_offset = 0;
                stage_result = self.cmd(&mut child, c, &buf, &mut next);
                code = child.status;
            } else {
                stage_result = self.cmd(s, c, &buf, &mut next);
                code = s.status;
            }
            if suppress_stage_errexit { self.errexit_suppression -= 1; }
            stage_result?;
            stage_codes.push(code);
            buf = next;
        }
        if s.pipefail {
            code = stage_codes.iter().rev().copied().find(|status| *status != 0).unwrap_or(code);
        }
        s.pipe_statuses = stage_codes;
        s.status = if p.bang() { u8::from(code == 0) } else { code };
        if s.errexit && s.status != 0 && !errexit_exempt && !p.bang() && self.errexit_suppression == 0 {
            s.exit = true;
        }
        push(out, &buf)
    }
    fn cmd<'a>(
        &mut self,
        s: &mut State,
        c: Command<'a>,
        input: &str,
        out: &mut String,
    ) -> Result<()> {
        self.tick()?;
        let offset = (c.span().lo as usize).min(s.line_source.len());
        s.current_line = s.line_base.saturating_add(
            s.line_source[..offset].iter().filter(|&&byte| byte == b'\n').count() as u32,
        );
        if self.depth >= 24 {
            return Err(RESOURCE);
        }
        self.depth += 1;
        let redirs = c.redirs();
        let multiple_heredocs = redirs.len() > 1
            && redirs.iter().all(|redir| {
                matches!(
                    (redir.op(), redir.target()),
                    (RedirOp::HereDoc { .. }, RedirTarget::HereDoc(_))
                )
            });
        if c.pipe_stderr() || (redirs.len() > 1 && !multiple_heredocs) {
            return Err(UNSUPPORTED);
        }
        let mut stdin_data = None;
        let mut restore_stdin_offset = None;
        let mut redirect = None;
        let output_start = out.len();
        for r in redirs.iter() {
            if r.fd().is_some() {
                return Err(UNSUPPORTED);
            }
            if matches!(r.op(), RedirOp::Out | RedirOp::Append | RedirOp::Clobber) {
                let RedirTarget::Word(w) = r.target() else {
                    return Err(UNSUPPORTED);
                };
                let path = self.scalar(s, w)?;
                if glob::has_meta(path.as_bytes(), false) {
                    return Err(UNSUPPORTED);
                }
                let path = self.workspace_path(s, &path)?;
                let opened = self.host.redirect_with_options(
                    &path,
                    r.op() == RedirOp::Append,
                    s.noclobber,
                    r.op() == RedirOp::Clobber,
                    s.umask,
                );
                match opened {
                    Ok(file) => redirect = Some(file),
                    Err("bash_noclobber") => {
                        self.host.diagnostic("bash: cannot overwrite existing file\n")?;
                        s.status = 1;
                        self.depth -= 1;
                        return Ok(());
                    }
                    Err(error) => return Err(error),
                }
            } else {
                let data = match (r.op(), r.target()) {
                    (RedirOp::In, RedirTarget::Word(w)) => {
                        let path = self.scalar(s, w)?;
                        if glob::has_meta(path.as_bytes(), false) {
                            return Err(UNSUPPORTED);
                        }
                        let path = self.workspace_path(s, &path)?;
                        self.host.read(&path)?
                    }
                    (RedirOp::HereString, RedirTarget::Word(w)) => self.scalar(s, w)? + "\n",
                    (RedirOp::HereDoc { .. }, RedirTarget::HereDoc(document)) => {
                        if document.quoted() {
                            text(document.text())?.to_owned()
                        } else {
                            let (tree, root) = parse_text(
                                document.text(),
                                Features::NONE,
                                TextMode::HereDoc,
                            )
                            .map_err(|_| "bash_parse_error")?;
                            self.scalar(s, Word::at(&tree, root))?
                        }
                    }
                    _ => return Err("bash_write_redirect_denied"),
                };
                self.charge(data.len())?;
                stdin_data = Some(data);
            }
        }
        if stdin_data.is_some() {
            restore_stdin_offset = Some(s.stdin_offset);
            s.stdin_offset = 0;
        }
        let stdin = stdin_data.as_deref().unwrap_or(input);
        match c.kind() {
            CommandKind::Simple(x) => self.simple(s, x, stdin, out)?,
            CommandKind::Cond(expression) => s.status = u8::from(!self.condition(s, expression)?),
            CommandKind::Brace(l) => self.list(s, l, stdin, out)?,
            CommandKind::Subshell(l) => {
                let mut sub = s.clone();
                self.list(&mut sub, l, stdin, out)?;
                s.status = sub.status;
            }
            CommandKind::Case(expression) => {
                let subject = self.scalar(s, expression.word())?;
                let mut fall_through = false;
                let mut matched_any = false;
                for arm in expression.arms() {
                    let matched = fall_through || arm.patterns().iter().try_fold(false, |found, pattern| {
                        if found { return Ok(true); }
                        let value = self.pattern_scalar(s, pattern)?;
                        self.charge(value.len())?;
                        Ok(glob::pattern_matches_with_options(
                            value.as_bytes(), subject.as_bytes(), s.extglob, s.nocasematch,
                        ).ok_or(RESOURCE)?)
                    })?;
                    if !matched { continue; }
                    matched_any = true;
                    self.list(s, arm.body(), stdin, out)?;
                    if s.exit || s.returning || s.loop_control.is_some() { break; }
                    match arm.term() {
                        CaseTerm::Break => break,
                        CaseTerm::FallThrough => fall_through = true,
                        CaseTerm::Continue => fall_through = false,
                    }
                }
                if !matched_any { s.status = 0; }
            }
            CommandKind::Arith(expression) => {
                let value = arithmetic_omp::evaluate_with_options(text(expression.src())?, &mut s.vars, &mut s.arrays, s.nounset)?;
                s.status = u8::from(value == 0);
            }
            CommandKind::ArithFor(expression) => {
                let init = text(expression.init().src())?;
                if !init.trim().is_empty() { arithmetic_omp::evaluate_with_options(init, &mut s.vars, &mut s.arrays, s.nounset)?; }
                s.loop_depth += 1;
                loop {
                    self.tick()?;
                    let condition = text(expression.cond().src())?;
                    if !condition.trim().is_empty() && arithmetic_omp::evaluate_with_options(condition, &mut s.vars, &mut s.arrays, s.nounset)? == 0 {
                        s.status = 0;
                        break;
                    }
                    self.list(s, expression.body(), stdin, out)?;
                    if s.exit || s.returning { break; }
                    match self.take_loop_action(s) {
                        Some(LoopAction::Break | LoopAction::Propagate) => break,
                        Some(LoopAction::Continue) | None => {}
                    }
                    let step = text(expression.step().src())?;
                    if !step.trim().is_empty() { arithmetic_omp::evaluate_with_options(step, &mut s.vars, &mut s.arrays, s.nounset)?; }
                }
                s.loop_depth -= 1;
            }
            CommandKind::FuncDef(f) => {
                let first_body_command = match f.body().kind() {
                    CommandKind::Brace(list) => list.items().iter().next()
                        .and_then(|item| item.and_or().first().stages().iter().next()),
                    _ => None,
                };
                let first_body_line = first_body_command
                    .map(|command| {
                        let offset = (command.span().lo as usize).min(s.line_source.len());
                        s.line_base.saturating_add(
                            s.line_source[..offset].iter().filter(|&&byte| byte == b'\n').count() as u32,
                        )
                    })
                    .unwrap_or(s.current_line);
                let body = print(f.body(), PrintStyle::DeclareF);
                let body = String::from_utf8(body).map_err(|_| "bash_invalid_utf8")?;
                let name = text(f.name())?.to_owned();
                let source = s.source_frames.last().cloned().unwrap_or_else(|| "bash".to_owned());
                s.funcs.insert(name.clone(), body);
                s.function_sources.insert(name.clone(), source);
                s.function_body_first_lines.insert(name, first_body_line.saturating_sub(1));
                s.status = 0;
            }
            CommandKind::If(x) => {
                let mut body = x.else_body();
                for arm in x.arms() {
                    self.list_suppressing_errexit(s, arm.cond, stdin, out)?;
                    if s.exit || s.returning || s.loop_control.is_some() {
                        break;
                    }
                    if s.status == 0 {
                        body = Some(arm.body);
                        break;
                    }
                }
                if !s.exit && !s.returning && s.loop_control.is_none() {
                    if let Some(l) = body {
                        self.list(s, l, stdin, out)?
                    } else {
                        s.status = 0
                    }
                }
            }
            CommandKind::For(x) => {
                let args = if let Some(words) = x.words() {
                    self.words(s, words)?
                } else {
                    s.args.clone()
                };
                if args.is_empty() {
                    s.status = 0
                }
                s.loop_depth += 1;
                for arg in args {
                    self.tick()?;
                    s.vars.insert(text(x.var())?.into(), arg);
                    self.list(s, x.body(), stdin, out)?;
                    if s.exit || s.returning {
                        break;
                    }
                    match self.take_loop_action(s) {
                        Some(LoopAction::Break | LoopAction::Propagate) => break,
                        Some(LoopAction::Continue) | None => {}
                    }
                }
                s.loop_depth -= 1;
            }
            CommandKind::While(x) => {
                let mut last = 0;
                s.loop_depth += 1;
                loop {
                    self.tick()?;
                    self.list_suppressing_errexit(s, x.cond(), stdin, out)?;
                    if s.exit || s.returning {
                        break;
                    }
                    match self.take_loop_action(s) {
                        Some(LoopAction::Break | LoopAction::Propagate) => break,
                        Some(LoopAction::Continue) => continue,
                        None => {}
                    }
                    if (s.status == 0) == x.until() {
                        s.status = last;
                        break;
                    }
                    self.list(s, x.body(), stdin, out)?;
                    last = s.status;
                    if s.exit || s.returning {
                        break;
                    }
                    match self.take_loop_action(s) {
                        Some(LoopAction::Break | LoopAction::Propagate) => break,
                        Some(LoopAction::Continue) | None => {}
                    }
                }
                s.loop_depth -= 1;
            }
            _ => return Err(UNSUPPORTED),
        }
        if let Some(mut file) = redirect {
            file.write_all(&out.as_bytes()[output_start..])
                .map_err(|_| "bash_write_failed")?;
            out.truncate(output_start);
        }
        if let Some(offset) = restore_stdin_offset {
            s.stdin_offset = offset;
        }
        self.depth -= 1;
        Ok(())
    }

    fn scalar<'a>(&mut self, s: &mut State, w: Word<'a>) -> Result<String> {
        let mut v = String::new();
        for p in w.parts().iter() {
            push(&mut v, &self.part(s, p.get())?)?
        }
        self.charge(v.len())?;
        Ok(v)
    }

    fn tilde_directory(&self, s: &State, prefix: &str) -> Result<Option<String>> {
        let variable = match prefix {
            "" => "HOME",
            "+" => "PWD",
            "-" => "OLDPWD",
            _ => return Err(UNSUPPORTED),
        };
        let Some(path) = s.vars.get(variable) else { return Ok(None) };
        self.workspace_path(s, path)?;
        Ok(Some(path.clone()))
    }

    fn assignment_scalar<'a>(&mut self, s: &mut State, w: Word<'a>) -> Result<String> {
        let parts: Vec<_> = w.parts().iter().map(|part| part.get()).collect();
        let mut value = String::new();
        let mut tilde_candidate = true;
        for (part_index, part) in parts.iter().enumerate() {
            if let Part::Lit(raw) = part {
                let literal = text(raw)?;
                let bytes = literal.as_bytes();
                let mut cursor = 0;
                let mut index = 0;
                while index < bytes.len() {
                    if bytes[index] == b'~' && tilde_candidate {
                        let end = bytes[index + 1..]
                            .iter()
                            .position(|byte| matches!(*byte, b'/' | b':'))
                            .map(|offset| index + 1 + offset)
                            .or_else(|| (part_index + 1 == parts.len()).then_some(bytes.len()));
                        if let Some(end) = end {
                            let prefix = text(&bytes[index + 1..end])?;
                            if let Some(directory) = self.tilde_directory(s, prefix)? {
                                push(&mut value, text(&bytes[cursor..index])?)?;
                                push(&mut value, &directory)?;
                                cursor = end;
                                index = end;
                                tilde_candidate = false;
                                continue;
                            }
                        }
                    }
                    tilde_candidate = bytes[index] == b':';
                    index += 1;
                }
                push(&mut value, text(&bytes[cursor..])?)?;
            } else {
                push(&mut value, &self.part(s, *part)?)?;
                tilde_candidate = false;
            }
        }
        self.charge(value.len())?;
        Ok(value)
    }

    fn array_index<'a>(&mut self, s: &mut State, w: Word<'a>) -> Result<usize> {
        let expression = self.scalar(s, w)?;
        let index = arithmetic_omp::evaluate_with_options(&expression, &mut s.vars, &mut s.arrays, s.nounset)?;
        let index = usize::try_from(index).map_err(|_| UNSUPPORTED)?;
        if index >= MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
        Ok(index)
    }

    fn array_values<'a>(&self, s: &State, name: &str) -> Vec<String> {
        if name == "BASH_SOURCE" {
            return s.source_frames.iter().rev().cloned().collect();
        }
        if name == "FUNCNAME" {
            if !s.function_frames.iter().any(Option::is_some) { return Vec::new(); }
            return s.function_frames.iter().rev()
                .map(|frame| frame.as_deref().unwrap_or("source").to_owned())
                .collect();
        }
        if name == "BASH_LINENO" {
            return s.call_lines.iter().rev().map(u32::to_string).collect();
        }
        if name == "BASH_ARGC" {
            if !s.extdebug { return Vec::new(); }
            return s.argument_frames.iter().rev().filter_map(Option::as_ref)
                .map(|args| args.len().to_string())
                .chain(std::iter::once(s.argument_base.as_ref().unwrap_or(&s.args).len().to_string())).collect();
        }
        if name == "BASH_ARGV" {
            if !s.extdebug { return Vec::new(); }
            return s.argument_frames.iter().rev()
                .filter_map(Option::as_ref)
                .flat_map(|args| args.iter().rev().cloned())
                .chain(s.argument_base.as_ref().unwrap_or(&s.args).iter().rev().cloned()).collect();
        }
        if name == "PIPESTATUS" {
            return s.pipe_statuses.iter().map(u8::to_string).collect();
        }
        s.arrays.get(name).map(|array| array.iter().flatten().cloned().collect()).unwrap_or_default()
    }

    fn dynamic_array_is_set(s: &State, name: &str) -> bool {
        match name {
            "BASH_SOURCE" => !s.source_frames.is_empty(),
            "FUNCNAME" => s.function_frames.iter().any(Option::is_some),
            "BASH_LINENO" | "PIPESTATUS" | "BASH_ARGC" | "BASH_ARGV" => true,
            _ => s.arrays.contains_key(name),
        }
    }
    fn prefixed_variable_names(&self, s: &State, prefix: &str) -> Vec<String> {
        let mut names = s.vars.keys().chain(s.arrays.keys())
            .filter(|name| name.starts_with(prefix))
            .cloned()
            .collect::<Vec<_>>();
        names.sort();
        names.dedup();
        names
    }

    fn ifs_first_character(s: &State) -> String {
        match s.vars.get("IFS") {
            Some(ifs) => ifs.chars().next().map_or_else(String::new, |character| character.to_string()),
            None => " ".to_owned(),
        }
    }

    fn quoted_values<'a>(&self, s: &State, param: Param<'a>) -> Result<Option<Vec<String>>> {
        if let ParamOp::PrefixNames { star } = param.op() {
            if param.index().is_some() { return Err(UNSUPPORTED); }
            let ParamName::Var(prefix) = param.name() else { return Err(UNSUPPORTED) };
            let names = self.prefixed_variable_names(s, text(prefix)?);
            return Ok(Some(if star {
                vec![names.join(&Self::ifs_first_character(s))]
            } else {
                names
            }));
        }
        if param.indirect() || !matches!(param.op(), ParamOp::None) {
            return Ok(None);
        }
        Ok(match param.name() {
            ParamName::Special(Special::At) if param.index().is_none() => Some(s.args.clone()),
            ParamName::Special(Special::Star) if param.index().is_none() => Some(vec![s.args.join(" ")]),
            ParamName::Var(name) => {
                let name = text(name)?;
                if name == "LINENO" && param.index().is_some() { return Err(UNSUPPORTED); }
                match param.index() {
                    Some(Subscript::At) => {
                        if s.nounset && !Self::dynamic_array_is_set(s, name) { return Err("bash_unbound_variable"); }
                        Some(self.array_values(s, name))
                    }
                    Some(Subscript::Star) => {
                        if s.nounset && !Self::dynamic_array_is_set(s, name) { return Err("bash_unbound_variable"); }
                        Some(vec![self.array_values(s, name).join(&Self::ifs_first_character(s))])
                    }
                    _ => None,
                }
            }
            _ => None,
        })
    }
    fn pattern_scalar<'a>(&mut self, s: &mut State, word: Word<'a>) -> Result<String> {
        fn quote(value: &str, out: &mut String) -> Result<()> {
            for character in value.chars() {
                if matches!(character, '*' | '?' | '[' | ']' | '\\') { push(out, "\\")?; }
                let mut buffer = [0; 4];
                push(out, character.encode_utf8(&mut buffer))?;
            }
            Ok(())
        }
        let mut result = String::new();
        for item in word.parts().iter() {
            let part = item.get();
            match part {
                Part::Lit(raw) => push(&mut result, text(raw)?)?,
                Part::Escaped(raw) | Part::SQuote(raw) => quote(text(raw)?, &mut result)?,
                Part::AnsiC(raw) => quote(text(&ansi_decode(raw))?, &mut result)?,
                Part::DQuote(parts) | Part::Locale(parts) => {
                    for nested in parts.iter() {
                        let value = self.part(s, nested.get())?;
                        quote(&value, &mut result)?;
                    }
                }
                Part::DroppedQuote => {}
                _ => push(&mut result, &self.part(s, part)?)?,
            }
        }
        self.charge(result.len())?;
        Ok(result)
    }

    fn regex_scalar<'a>(&mut self, s: &mut State, word: Word<'a>) -> Result<String> {
        fn quote(value: &str, out: &mut String) -> Result<()> {
            for character in value.chars() {
                if matches!(character, '\\' | '.' | '^' | '$' | '|' | '?' | '*' | '+' | '(' | ')' | '[' | ']' | '{' | '}') {
                    push(out, "\\")?;
                }
                let mut buffer = [0; 4];
                push(out, character.encode_utf8(&mut buffer))?;
            }
            Ok(())
        }
        let mut result = String::new();
        for item in word.parts().iter() {
            let part = item.get();
            match part {
                Part::Lit(raw) => push(&mut result, text(raw)?)?,
                Part::Escaped(raw) | Part::SQuote(raw) => quote(text(raw)?, &mut result)?,
                Part::AnsiC(raw) => quote(text(&ansi_decode(raw))?, &mut result)?,
                Part::DQuote(parts) | Part::Locale(parts) => {
                    for nested in parts.iter() {
                        quote(&self.part(s, nested.get())?, &mut result)?;
                    }
                }
                Part::DroppedQuote => {}
                _ => push(&mut result, &self.part(s, part)?)?,
            }
            if result.len() > 8192 { return Err(RESOURCE); }
        }
        Ok(result)
    }

    fn replacement_value<'a>(&mut self, s: &mut State, word: Word<'a>, matched: &str) -> Result<String> {
        let mut result = String::new();
        for item in word.parts().iter() {
            match item.get() {
                Part::Lit(raw) => {
                    let literal = text(raw)?;
                    let mut start = 0;
                    for (index, byte) in literal.bytes().enumerate() {
                        if byte == b'&' {
                            push(&mut result, &literal[start..index])?;
                            push(&mut result, matched)?;
                            start = index + 1;
                        }
                    }
                    push(&mut result, &literal[start..])?;
                }
                Part::DQuote(parts) | Part::Locale(parts) => {
                    for nested in parts.iter() {
                        push(&mut result, &self.part(s, nested.get())?)?;
                    }
                }
                part => push(&mut result, &self.part(s, part)?)?,
            }
        }
        self.charge(result.len())?;
        Ok(result)
    }

    fn part<'a>(&mut self, s: &mut State, p: Part<'a>) -> Result<String> {
        self.tick()?;
        match p {
            Part::AnsiC(raw) => Ok(text(&ansi_decode(raw))?.into()),
            Part::Arith(expression) => Ok(arithmetic_omp::evaluate_with_options(text(expression.src())?, &mut s.vars, &mut s.arrays, s.nounset)?.to_string()),
            Part::Lit(b) | Part::Escaped(b) | Part::SQuote(b) => Ok(text(b)?.into()),
            Part::DQuote(parts) => {
                let mut v = String::new();
                for p in parts.iter() {
                    push(&mut v, &self.part(s, p.get())?)?
                }
                Ok(v)
            }
            Part::Comsub(x) if matches!(x.kind(), ComsubKind::Dollar | ComsubKind::Backtick) => {
                let mut v = String::new();
                let mut child = s.clone();
                // Bash clears errexit in command substitutions unless inherit_errexit/POSIX mode is enabled.
                child.errexit = s.errexit && s.inherit_errexit;
                self.list(&mut child, x.body(), "", &mut v)?;
                self.substitution_status = Some(child.status);
                Ok(v.trim_end_matches('\n').into())
            }
            Part::Param(x) if matches!(x.op(), ParamOp::Indirect) => {
                if x.index().is_some() {
                    return Err(UNSUPPORTED);
                }
                let ParamName::Var(reference) = x.name() else { return Err(UNSUPPORTED) };
                let reference = text(reference)?;
                let target = s.vars.get(reference)
                    .or_else(|| s.arrays.get(reference).and_then(|array| array.first()).and_then(Option::as_ref))
                    .ok_or(if s.nounset { "bash_unbound_variable" } else { UNSUPPORTED })?;
                if !Self::is_valid_variable_name(target) {
                    return Err(UNSUPPORTED);
                }
                match s.vars.get(target).cloned()
                    .or_else(|| s.arrays.get(target).and_then(|array| array.first()).and_then(Clone::clone)) {
                    Some(value) => Ok(value),
                    None if s.nounset => Err("bash_unbound_variable"),
                    None => Ok(String::new()),
                }
            }
            Part::Param(x) if matches!(x.op(), ParamOp::PrefixNames { .. }) => {
                if x.index().is_some() { return Err(UNSUPPORTED); }
                let ParamName::Var(prefix) = x.name() else { return Err(UNSUPPORTED) };
                let names = self.prefixed_variable_names(s, text(prefix)?);
                let value = names.join(&Self::ifs_first_character(s));
                self.charge(value.len())?;
                Ok(value)
            }
            Part::Param(x) if !x.indirect() => {
                let name = x.name();
                let variable = match name { ParamName::Var(n) => Some(text(n)?), _ => None };
                if variable == Some("LINENO") && x.index().is_some() { return Err(UNSUPPORTED); }
                let mut array_reference_is_set = false;
                let array_values = if let Some(variable) = variable {
                    match x.index() {
                        Some(Subscript::Expr(index)) => {
                            let index = self.array_index(s, index)?;
                            let value = if matches!(variable, "BASH_SOURCE" | "FUNCNAME" | "BASH_LINENO" | "BASH_ARGC" | "BASH_ARGV" | "PIPESTATUS") {
                                self.array_values(s, variable).get(index).cloned()
                            } else {
                                s.arrays.get(variable).and_then(|a| a.get(index)).and_then(Clone::clone)
                            };
                            array_reference_is_set = value.is_some();
                            value.into_iter().collect()
                        }
                        Some(Subscript::At | Subscript::Star) => {
                            array_reference_is_set = Self::dynamic_array_is_set(s, variable);
                            self.array_values(s, variable)
                        }
                        None => {
                            let value = if variable == "LINENO" {
                                Some(s.current_line.to_string())
                            } else if matches!(variable, "BASH_SOURCE" | "FUNCNAME" | "BASH_LINENO" | "BASH_ARGC" | "BASH_ARGV" | "PIPESTATUS") {
                                self.array_values(s, variable).first().cloned()
                            } else {
                                s.arrays.get(variable).and_then(|a| a.first()).and_then(Clone::clone)
                            };
                            array_reference_is_set = value.is_some();
                            value.into_iter().collect()
                        }
                    }
                } else { Vec::new() };
                let val = match name {
                    ParamName::Var(n) => {
                        if x.index().is_some() { array_reference_is_set.then(|| array_values.join(" ")) }
                        else if text(n)? == "LINENO" { Some(s.current_line.to_string()) }
                        else if matches!(text(n)?, "BASH_SOURCE" | "FUNCNAME" | "BASH_LINENO" | "BASH_ARGC" | "BASH_ARGV" | "PIPESTATUS") { array_values.first().cloned() }
                        else { s.vars.get(text(n)?).cloned().or_else(|| array_values.first().cloned()) }
                    }
                    ParamName::Positional(0) if x.index().is_none() => Some("bash".to_owned()),
                    ParamName::Positional(i) if i > 0 && x.index().is_none() => s.args.get(i as usize - 1).cloned(),
                    ParamName::Special(Special::At | Special::Star) => Some(s.args.join(" ")),
                    ParamName::Special(Special::Status) => Some(s.status.to_string()),
                    ParamName::Special(Special::Count) => Some(s.args.len().to_string()),
                    ParamName::Special(Special::Flags) => {
                        let mut flags = String::new();
                        if s.errexit { flags.push('e'); }
                        if s.nounset { flags.push('u'); }
                        if s.noglob { flags.push('f'); }
                        if s.noclobber { flags.push('C'); }
                        Some(flags)
                    },
                    _ => return Err(UNSUPPORTED),
                };
                let length_of_set_array_hole = matches!(x.op(), ParamOp::Length)
                    && matches!(x.index(), Some(Subscript::Expr(_)))
                    && variable.is_some_and(|name| s.arrays.contains_key(name));
                if s.nounset && val.is_none() && !length_of_set_array_hole
                    && matches!(x.op(), ParamOp::None | ParamOp::Length | ParamOp::Trim { .. } | ParamOp::Substr { .. } | ParamOp::Replace { .. }) {
                    return Err("bash_unbound_variable");
                }
                match x.op() {
                    ParamOp::None => Ok(val.unwrap_or_default()),
                    ParamOp::Length => if variable.is_some() && matches!(x.index(), Some(Subscript::At | Subscript::Star)) {
                        Ok(array_values.len().to_string())
                    } else { Ok(val.unwrap_or_default().chars().count().to_string()) },
                    ParamOp::Error { colon, word } => match val {
                        Some(value) if !colon || !value.is_empty() => Ok(value),
                        _ => {
                            let message = match word {
                                Some(word) => self.scalar(s, word)?,
                                None if colon => "parameter null or not set".into(),
                                None => "parameter not set".into(),
                            };
                            let parameter = match name {
                                ParamName::Var(name) => text(name)?.to_owned(),
                                ParamName::Positional(index) => index.to_string(),
                                ParamName::Special(_) => "parameter".into(),
                            };
                            self.host.diagnostic(&format!("{parameter}: {message}\n"))?;
                            Err("bash_parameter_error")
                        }
                    },
                    ParamOp::Transform(transform) => {
                        if matches!(x.index(), Some(Subscript::At | Subscript::Star)) {
                            return Err(UNSUPPORTED);
                        }
                        let value = val.unwrap_or_default();
                        match transform {
                            b'Q' => Ok(quote_for_printf(&value, true)),
                            b'U' => Ok(value.to_uppercase()),
                            b'L' => Ok(value.to_lowercase()),
                            b'u' => {
                                let mut characters = value.chars();
                                let Some(first) = characters.next() else { return Ok(value) };
                                Ok(first.to_uppercase().chain(characters).collect())
                            }
                            _ => Err(UNSUPPORTED),
                        }
                    }
                    ParamOp::Case { mode, all, pat } => {
                        if matches!(x.index(), Some(Subscript::At | Subscript::Star)) {
                            return Err(UNSUPPORTED);
                        }
                        let value = val.unwrap_or_default();
                        let pattern = pat.map(|pattern| self.pattern_scalar(s, pattern)).transpose()?;
                        let characters: Vec<char> = value.chars().collect();
                        if pattern.as_ref().is_some_and(|pattern|
                            pattern.len().saturating_mul(characters.len().max(1)) > 2_000_000) {
                            return Err(RESOURCE);
                        }
                        let convert = |character: char| -> String {
                            match mode {
                                CaseMode::Upper => character.to_uppercase().collect(),
                                CaseMode::Lower => character.to_lowercase().collect(),
                                CaseMode::Toggle => {
                                    if character.is_uppercase() {
                                        character.to_lowercase().collect()
                                    } else {
                                        character.to_uppercase().collect()
                                    }
                                }
                            }
                        };
                        let mut result = String::with_capacity(value.len());
                        for (index, character) in characters.into_iter().enumerate() {
                            let selected = (all || index == 0) && match &pattern {
                                Some(pattern) => glob::pattern_matches(
                                    pattern.as_bytes(), character.encode_utf8(&mut [0; 4]).as_bytes(), s.extglob,
                                ).ok_or(RESOURCE)?,
                                None => true,
                            };
                            if selected { push(&mut result, &convert(character))?; }
                            else { push(&mut result, &character.to_string())?; }
                        }
                        Ok(result)
                    }
                    ParamOp::Default { colon, word } => match val {
                        Some(v) if !colon || !v.is_empty() => Ok(v),
                        _ => self.scalar(s, word),
                    },
                    ParamOp::Assign { colon, word } => match val {
                        Some(v) if !colon || !v.is_empty() => Ok(v),
                        _ => {
                            let value = self.scalar(s, word)?;
                            let ParamName::Var(variable) = name else { return Err(UNSUPPORTED) };
                            s.vars.insert(text(variable)?.to_owned(), value.clone());
                            Ok(value)
                        }
                    },
                    ParamOp::Alt { colon, word } => match val {
                        Some(v) if !colon || !v.is_empty() => self.scalar(s, word),
                        _ => Ok(String::new()),
                    },
                    ParamOp::Trim { suffix, longest, pat } => {
                        if x.index().is_some() { return Err(UNSUPPORTED); }
                        let subject = val.unwrap_or_default();
                        let pattern = self.pattern_scalar(s, pat)?;
                        if pattern.len().saturating_mul(subject.len().saturating_add(1)) > 2_000_000 {
                            return Err(RESOURCE);
                        }
                        let mut boundaries: Vec<usize> = subject.char_indices().map(|(index, _)| index).collect();
                        boundaries.push(subject.len());
                        let candidates: Box<dyn Iterator<Item = usize>> = if longest != suffix {
                            Box::new((0..boundaries.len()).rev())
                        } else { Box::new(0..boundaries.len()) };
                        let mut matched = None;
                        let mut budget = 0usize;
                        for candidate in candidates {
                            let slice = if suffix { &subject[boundaries[candidate]..] }
                                else { &subject[..boundaries[candidate]] };
                            budget = budget.saturating_add(pattern.len().saturating_mul(slice.len().max(1)));
                            if budget > 2_000_000 { return Err(RESOURCE); }
                            if glob::pattern_matches(pattern.as_bytes(), slice.as_bytes(), s.extglob).ok_or(RESOURCE)? {
                                matched = Some(boundaries[candidate]);
                                break;
                            }
                        }
                        let Some(boundary) = matched else { return Ok(subject) };
                        Ok(if suffix { subject[..boundary].to_owned() } else { subject[boundary..].to_owned() })
                    }
                    ParamOp::Substr { offset, len } => {
                        if x.index().is_some() { return Err(UNSUPPORTED); }
                        let subject = val.unwrap_or_default();
                        let offset = arithmetic_omp::evaluate_with_options(text(offset.src())?, &mut s.vars, &mut s.arrays, s.nounset)?;
                        let characters: Vec<char> = subject.chars().collect();
                        let start = if offset < 0 {
                            characters.len().saturating_sub(usize::try_from(offset.unsigned_abs()).unwrap_or(usize::MAX))
                        } else { usize::try_from(offset).map_err(|_| RESOURCE)?.min(characters.len()) };
                        let end = if let Some(length) = len {
                            let length = arithmetic_omp::evaluate_with_options(text(length.src())?, &mut s.vars, &mut s.arrays, s.nounset)?;
                            if length < 0 { return Err(UNSUPPORTED); }
                            start.saturating_add(usize::try_from(length).map_err(|_| RESOURCE)?).min(characters.len())
                        } else { characters.len() };
                        Ok(characters[start..end].iter().collect())
                    }
                    ParamOp::Replace { mode, pat, rep } => {
                        if x.index().is_some() { return Err(UNSUPPORTED); }
                        let subject = val.unwrap_or_default();
                        let pattern = self.pattern_scalar(s, pat)?;
                        if pattern.is_empty() || pattern.len().saturating_mul(subject.len().max(1)) > 2_000_000 {
                            return Err(if pattern.is_empty() { UNSUPPORTED } else { RESOURCE });
                        }
                        if !subject.is_ascii() && glob::has_meta(pattern.as_bytes(), false) { return Err(UNSUPPORTED); }
                        let mut boundaries: Vec<usize> = subject.char_indices().map(|(index, _)| index).collect();
                        boundaries.push(subject.len());
                        let mut matches = Vec::<(usize, usize)>::new();
                        let mut budget = 0usize;
                        match mode {
                            ReplaceMode::Prefix => {
                                for end in (1..boundaries.len()).rev() {
                                    let slice = &subject[..boundaries[end]];
                                    budget = budget.saturating_add(pattern.len().saturating_mul(slice.len()));
                                    if budget > 2_000_000 { return Err(RESOURCE); }
                                    if glob::pattern_matches(pattern.as_bytes(), slice.as_bytes(), s.extglob).ok_or(RESOURCE)? {
                                        matches.push((0, boundaries[end]));
                                        break;
                                    }
                                }
                            }
                            ReplaceMode::Suffix => {
                                for start in 0..boundaries.len().saturating_sub(1) {
                                    let slice = &subject[boundaries[start]..];
                                    budget = budget.saturating_add(pattern.len().saturating_mul(slice.len()));
                                    if budget > 2_000_000 { return Err(RESOURCE); }
                                    if glob::pattern_matches(pattern.as_bytes(), slice.as_bytes(), s.extglob).ok_or(RESOURCE)? {
                                        matches.push((boundaries[start], subject.len()));
                                        break;
                                    }
                                }
                            }
                            ReplaceMode::First | ReplaceMode::All => {
                                let mut start = 0usize;
                                while start + 1 < boundaries.len() {
                                    let mut found = None;
                                    for end in ((start + 1)..boundaries.len()).rev() {
                                        let slice = &subject[boundaries[start]..boundaries[end]];
                                        budget = budget.saturating_add(pattern.len().saturating_mul(slice.len()));
                                        if budget > 2_000_000 { return Err(RESOURCE); }
                                        if glob::pattern_matches_with_options(
                                            pattern.as_bytes(), slice.as_bytes(), s.extglob, s.nocasematch,
                                        ).ok_or(RESOURCE)? {
                                            found = Some(end);
                                            break;
                                        }
                                    }
                                    if let Some(end) = found {
                                        matches.push((boundaries[start], boundaries[end]));
                                        if mode == ReplaceMode::First { break; }
                                        start = end;
                                    } else { start += 1; }
                                }
                            }
                        }
                        if matches.is_empty() { return Ok(subject); }
                        let mut result = String::new();
                        let mut cursor = 0;
                        for (start, end) in matches {
                            push(&mut result, &subject[cursor..start])?;
                            if let Some(word) = rep {
                                push(&mut result, &self.replacement_value(s, word, &subject[start..end])?)?;
                            }
                            cursor = end;
                        }
                        push(&mut result, &subject[cursor..])?;
                        self.charge(result.len())?;
                        Ok(result)
                    }
                    _ => Err(UNSUPPORTED),
                }
            }
            _ => Err(UNSUPPORTED),
        }
    }
    fn words<'a>(&mut self, s: &mut State, words: Seq<'a, Word<'a>>) -> Result<Vec<String>> {
        let mut args = Vec::new();
        for word in words.iter() {
            if s.braceexpand {
                match brace::expand(word) {
                    Ok(Some((tree, alternatives))) => {
                        for alternative in alternatives {
                            args.extend(self.word(s, Word::at(&tree, alternative))?);
                            if args.len() > MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
                        }
                    }
                    Ok(None) => args.extend(self.word(s, word)?),
                    Err(_) => return Err(RESOURCE),
                }
            } else {
                args.extend(self.word(s, word)?);
            }
            if args.len() > MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
        }
        Ok(args)
    }

    fn word<'a>(&mut self, s: &mut State, w: Word<'a>) -> Result<Vec<String>> {
        let mut args = Vec::new();
        let parts: Vec<_> = w.parts().iter().map(|part| part.get()).collect();
        let quoted_values = if let [Part::DQuote(inner)] = parts.as_slice() {
            let nested: Vec<_> = inner.iter().map(|part| part.get()).collect();
            match nested.as_slice() {
                [Part::Param(param)] => self.quoted_values(s, *param)?,
                _ => None,
            }
        } else { None };
        if let Some(values) = quoted_values {
            args.extend(values);
            if args.len() > MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
            return Ok(args);
        }
        let mut fields = vec![String::new()];
        let mut keep = false;
        let mut glob = false;
        let mut protected = false;
        for (part_index, part) in w.parts().iter().enumerate() {
            let p = part.get();
            if let Part::DQuote(quoted) | Part::Locale(quoted) = p {
                let mut saw_part = false;
                for nested in quoted.iter() {
                    saw_part = true;
                    let nested = nested.get();
                    if let Part::Param(param) = nested {
                        if let Some(values) = self.quoted_values(s, param)? {
                            for (index, value) in values.into_iter().enumerate() {
                                self.charge(value.len())?;
                                protected |= glob::has_meta(value.as_bytes(), s.extglob);
                                if index == 0 {
                                    push(fields.last_mut().unwrap(), &value)?;
                                } else {
                                    fields.push(value);
                                }
                                keep = true;
                            }
                            continue;
                        }
                    }
                    let value = self.part(s, nested)?;
                    self.charge(value.len())?;
                    protected |= glob::has_meta(value.as_bytes(), s.extglob);
                    push(fields.last_mut().unwrap(), &value)?;
                    keep = true;
                }
                if !saw_part {
                    keep = true;
                }
                continue;
            }
            let mut v = self.part(s, p)?;
            self.charge(v.len())?;
            let split = matches!(p, Part::Param(_) | Part::Comsub(_));
            let quoted = !split && !matches!(p, Part::Lit(_));
            if !quoted && part_index == 0 && matches!(p, Part::Lit(_)) && v.starts_with('~') {
                let suffix_start = v.find('/').unwrap_or(v.len());
                let prefix = &v[1..suffix_start];
                if matches!(prefix, "" | "+" | "-")
                    && (suffix_start < v.len() || parts.len() == 1)
                {
                    if let Some(directory) = self.tilde_directory(s, prefix)? {
                        let expanded = format!("{directory}{}", &v[suffix_start..]);
                        self.workspace_path(s, &expanded)?;
                        v = expanded;
                    }
                } else if !(suffix_start == v.len() && parts.len() > 1) {
                    return Err(UNSUPPORTED);
                }
            }
            if glob::has_meta(v.as_bytes(), s.extglob) {
                protected |= quoted;
                glob |= !quoted;
            }
            if split {
                let ifs = s.vars.get("IFS").map_or(" \t\n", String::as_str);
                for (index, field) in split_shell_fields(&v, ifs).into_iter().enumerate() {
                    self.charge(field.len())?;
                    if index == 0 {
                        push(fields.last_mut().unwrap(), &field)?;
                    } else {
                        fields.push(field);
                    }
                    keep = true;
                    if fields.len() > MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
                }
            } else {
                push(fields.last_mut().unwrap(), &v)?;
                keep = true
            }
        }
        if !keep {
            fields.pop();
        }
        if glob && protected && !s.noglob {
            return Err(UNSUPPORTED);
        }
        for field in fields {
            if glob && !s.noglob && glob::has_meta(field.as_bytes(), s.extglob) {
                self.tick()?;
                let mut pattern = self.workspace_path(s, &field)?;
                if !s.globstar {
                    pattern = pattern
                        .split('/')
                        .map(|segment| if segment == "**" { "*" } else { segment })
                        .collect::<Vec<_>>()
                        .join("/");
                }
                let hits = self.host.glob_with_options(
                    &pattern,
                    GlobOptions {
                        extglob: s.extglob && glob::has_extglob(field.as_bytes()),
                        dotglob: s.dotglob,
                        nocase: s.nocaseglob,
                    },
                )?;
                if !hits.is_empty() {
                    self.charge(hits.iter().map(String::len).sum())?;
                    let prefix = if s.cwd.is_empty() { String::new() } else { format!("{}/", s.cwd) };
                    for hit in hits {
                        args.push(hit.strip_prefix(&prefix).unwrap_or(&hit).to_owned());
                    }
                    continue;
                }
                if s.failglob {
                    self.host.diagnostic(&format!("bash: no match: {field}\n"))?;
                    return Err("bash_glob_no_match");
                }
                if s.nullglob {
                    continue;
                }
            }
            args.push(field);
        }
        if args.len() > 1024 {
            return Err(RESOURCE);
        }
        Ok(args)
    }

    fn simple<'a>(
        &mut self,
        s: &mut State,
        x: Simple<'a>,
        stdin: &str,
        out: &mut String,
    ) -> Result<()> {
        self.substitution_status = None;
        let mut prefix_assignments = BTreeMap::new();
        for a in x.assigns().iter() {
            if !x.words().is_empty() {
                if a.index().is_some() || a.append() { return Err(UNSUPPORTED); }
                let name = text(a.name())?.to_owned();
                let bytes = name.as_bytes();
                if bytes.is_empty() || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                    || !bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric()) {
                    return Err(UNSUPPORTED);
                }
                let AssignValue::Scalar(word) = a.value() else { return Err(UNSUPPORTED) };
                prefix_assignments.insert(name, self.assignment_scalar(s, word)?);
                continue;
            }
            let name = text(a.name())?.to_owned();
            match a.value() {
                AssignValue::Scalar(w) => {
                    let value = self.assignment_scalar(s, w)?;
                    if let Some(index) = a.index() {
                        let index = self.array_index(s, index)?;
                        let array = s.arrays.entry(name.clone()).or_default();
                        array.resize(array.len().max(index + 1), None);
                        if a.append() {
                            let mut combined = array[index].take().unwrap_or_default();
                            push(&mut combined, &value)?;
                            array[index] = Some(combined);
                        } else {
                            array[index] = Some(value);
                        }
                        s.vars.remove(&name);
                    } else if a.append() {
                        let array = s.arrays.entry(name.clone()).or_default();
                        let index = array.iter().rposition(Option::is_some).map_or(0, |i| i + 1);
                        if index >= MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
                        array.resize(array.len().max(index + 1), None);
                        array[index] = Some(value);
                        s.vars.remove(&name);
                    } else {
                        s.arrays.remove(&name);
                        s.vars.insert(name, value);
                    }
                }
                AssignValue::Array(elements) => {
                    let mut array = if a.append() { s.arrays.remove(&name).unwrap_or_default() } else { Vec::new() };
                    for element in elements.iter() {
                        let index = if let Some(key) = element.key() {
                            self.array_index(s, key)?
                        } else {
                            array.iter().rposition(Option::is_some).map_or(0, |i| i + 1)
                        };
                        if index >= MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
                        let value = self.scalar(s, element.value())?;
                        array.resize(array.len().max(index + 1), None);
                        if element.append() {
                            let mut combined = array[index].take().unwrap_or_default();
                            push(&mut combined, &value)?;
                            array[index] = Some(combined);
                        } else {
                            array[index] = Some(value);
                        }
                    }
                    s.vars.remove(&name);
                    s.arrays.insert(name, array);
                }
            }
        }
        let argv = self.words(s, x.words())?;
        let Some((name, args)) = argv.split_first() else {
            s.status = self.substitution_status.unwrap_or(0);
            return Ok(());
        };
        if let Some(body) = s.funcs.get(name).cloned() {
            if !prefix_assignments.is_empty() { return Err(UNSUPPORTED); }
            let caller_line = s.current_line;
            let previous_line_source = std::mem::take(&mut s.line_source);
            let previous_line_base = s.line_base;
            let previous_current_line = s.current_line;
            let old_args = std::mem::replace(&mut s.args, args.to_vec());
            let old_returning = std::mem::replace(&mut s.returning, false);
            let old_loop_depth = std::mem::replace(&mut s.loop_depth, 0);
            let old_loop_control = std::mem::replace(&mut s.loop_control, None);
            s.source_frames.push(s.function_sources.get(name).cloned().unwrap_or_else(|| "bash".to_owned()));
            s.function_frames.push(Some(name.clone()));
            if s.extdebug && s.argument_base.is_none() { s.argument_base = Some(old_args.clone()); }
            s.argument_frames.push(s.extdebug.then(|| args.to_vec()));
            s.call_lines.push(caller_line);
            s.locals.push(BTreeMap::new());
            let result = (|| {
                let program = parse_all(body.as_bytes(), Features::EXTGLOB)
                    .map_err(|_| "bash_parse_error")?;
                let rendered_first_line = program.commands.first().map(|unit| unit.line).unwrap_or(1);
                let line_base = s.function_body_first_lines.get(name).copied().unwrap_or(0);
                for unit in &program.commands {
                    set_line_context(s, unit.span.slice(body.as_bytes()),
                        line_base.saturating_add(unit.line.saturating_sub(rendered_first_line)));
                    self.list(s, unit.list(), stdin, out)?;
                    if s.exit || s.returning || s.loop_control.is_some() { break; }
                }
                Ok(())
            })();
            let locals = s.locals.pop().expect("function local scope");
            for (name, saved) in locals {
                s.vars.remove(&name);
                s.arrays.remove(&name);
                if let Some(value) = saved.scalar {
                    s.vars.insert(name.clone(), value);
                }
                if let Some(value) = saved.array {
                    s.arrays.insert(name.clone(), value);
                }
                if saved.exported { s.exported.insert(name); } else { s.exported.remove(&name); }
            }
            s.args = old_args;
            s.returning = old_returning;
            s.loop_depth = old_loop_depth;
            s.loop_control = old_loop_control;
            s.source_frames.pop();
            s.function_frames.pop();
            s.argument_frames.pop();
            s.call_lines.pop();
            s.line_source = previous_line_source;
            s.line_base = previous_line_base;
            s.current_line = previous_current_line;
            result?;
            return Ok(());
        }
        let a: Vec<_> = args.iter().map(String::as_str).collect();
        if !prefix_assignments.is_empty() && is_shell_builtin(&name) { return Err(UNSUPPORTED); }
        s.status = match name.as_str() {
            ":" | "true" => 0,
            "false" => 1,
            "let" => {
                let expressions = if a.first() == Some(&"--") { &a[1..] } else { &a[..] };
                if expressions.is_empty() {
                    self.host.diagnostic("let: expression expected\n")?;
                    1
                } else {
                    let mut last = 0;
                    for expression in expressions {
                        self.tick()?;
                        self.charge(expression.len())?;
                        match arithmetic_omp::evaluate_with_options(expression, &mut s.vars, &mut s.arrays, s.nounset) {
                            Ok(value) => last = value,
                            Err(error) => {
                                self.host.diagnostic(&format!("let: {expression}: {error}\n"))?;
                                last = 0;
                                break;
                            }
                        }
                    }
                    u8::from(last == 0)
                }
            }
            "umask" => match umask::execute(&a, s.umask) {
                Ok((mask, output)) => {
                    s.umask = mask;
                    if let Some(output) = output { push(out, &output)?; }
                    0
                }
                Err((status, message)) => {
                    self.host.diagnostic(&format!("umask: {message}\n"))?;
                    status
                }
            },
            "cd" => {
                let mut index = 0;
                let mut scan_options = true;
                while let Some(argument) = a.get(index) {
                    if scan_options && *argument == "--" {
                        scan_options = false;
                        index += 1;
                        continue;
                    }
                    if scan_options && argument.starts_with('-') && argument.len() > 1 {
                        for option in argument[1..].chars() {
                            if !matches!(option, 'L' | 'P') { return Err(UNSUPPORTED); }
                        }
                        index += 1;
                        continue;
                    }
                    if scan_options && argument.starts_with('-') && *argument != "-" {
                        return Err(UNSUPPORTED);
                    }
                    break;
                }
                let (target, print_new_directory) = match &a[index..] {
                    [] => match s.vars.get("HOME").filter(|value| !value.is_empty()) {
                        Some(home) => (home.as_str(), false),
                        None => {
                            self.host.diagnostic("cd: HOME not set\n")?;
                            s.status = 1;
                            return Ok(());
                        }
                    },
                    ["-"] => match s.vars.get("OLDPWD").filter(|value| !value.is_empty()) {
                        Some(old) => (old.as_str(), true),
                        None => {
                            self.host.diagnostic("cd: OLDPWD not set\n")?;
                            s.status = 1;
                            return Ok(());
                        }
                    },
                    [path] => (*path, false),
                    _ => return Err(UNSUPPORTED),
                };
                match self.workspace_path(s, target) {
                    Ok(path) if self.host.file_test(&path, FileTest::Directory).unwrap_or(false) => {
                        let previous = self.logical_pwd(s)?;
                        s.vars.insert("OLDPWD".into(), previous);
                        s.exported.insert("OLDPWD".into());
                        s.cwd = if path == "." { String::new() } else { path };
                        let next = self.logical_pwd(s)?;
                        s.vars.insert("PWD".into(), next.clone());
                        s.exported.insert("PWD".into());
                        if print_new_directory { push(out, &next)?; push(out, "\n")?; }
                        0
                    }
                    _ => {
                        self.host.diagnostic(&format!("cd: {target}: no such directory\n"))?;
                        1
                    }
                }
            }
            "source" | "." => {
                let mut operand_index = 0;
                let mut search_path = None;
                if a.first() == Some(&"-p") {
                    if a.len() < 3 {
                        self.host.diagnostic(&format!("{name}: filename argument required\n"))?;
                        s.status = 2;
                        return Ok(());
                    }
                    search_path = Some(a[1]);
                    operand_index = 2;
                } else if a.first() == Some(&"--") {
                    operand_index = 1;
                } else if a.first().is_some_and(|option| option.starts_with('-') && *option != "-") {
                    self.host.diagnostic(&format!("{name}: invalid option\n"))?;
                    s.status = 2;
                    return Ok(());
                }
                let operands = &a[operand_index..];
                let (path, source_args) = match operands.split_first() {
                    Some((path, rest)) => (*path, rest),
                    None => {
                        self.host.diagnostic(&format!("{name}: filename argument required\n"))?;
                        s.status = 2;
                        return Ok(());
                    }
                };
                if s.source_depth >= 24 {
                    return Err(RESOURCE);
                }
                let mut seen = BTreeSet::new();
                let mut sourced = None;
                let explicit_search = search_path.is_some() && !path.contains('/');
                let search_directories = if !path.contains('/') {
                    search_path.or_else(|| s.sourcepath.then(|| s.vars.get("PATH").map_or("", String::as_str)))
                } else {
                    None
                };
                if let Some(search_directories) = search_directories {
                    for directory in search_directories.split(':') {
                        self.tick()?;
                        let candidate = if directory.is_empty() || directory == "." {
                            path.to_owned()
                        } else {
                            format!("{directory}/{path}")
                        };
                        if let Ok(candidate) = self.workspace_path(s, &candidate) {
                            if seen.insert(candidate.clone()) {
                                if let Ok(script) = self.host.read(&candidate) {
                                    sourced = Some((candidate, script));
                                    break;
                                }
                            }
                        }
                    }
                }
                let current = match self.workspace_path(s, path) {
                    Ok(path) => path,
                    Err(_) => {
                        self.host.diagnostic(&format!("{name}: {path}: path denied\n"))?;
                        s.status = 1;
                        return Ok(());
                    }
                };
                if !explicit_search && seen.insert(current.clone()) {
                    self.tick()?;
                    if let Ok(script) = self.host.read(&current) {
                        sourced = Some((current, script));
                    }
                }
                let Some((_resolved, script)) = sourced else {
                    let reason = if explicit_search { "file not found" } else { "cannot open" };
                    self.host.diagnostic(&format!("{name}: {path}: {reason}\n"))?;
                    s.status = 1;
                    return Ok(());
                };
                if script.len() > 64 * 1024 || script.contains('\0') {
                    self.host.diagnostic(&format!("{name}: {path}: invalid or oversized script\n"))?;
                    s.status = 2;
                    return Ok(());
                }
                self.charge(script.len())?;
                let program = match parse_all(script.as_bytes(), Features::EXTGLOB) {
                    Ok(program) => program,
                    Err(_) => {
                        self.host.diagnostic(&format!("{name}: {path}: syntax error\n"))?;
                        s.status = 2;
                        return Ok(());
                    }
                };
                let previous_returning = std::mem::replace(&mut s.returning, false);
                let caller_args = s.args.clone();
                let previous_args = if source_args.is_empty() {
                    None
                } else {
                    Some(std::mem::replace(
                        &mut s.args,
                        source_args.iter().map(|arg| (*arg).to_owned()).collect(),
                    ))
                };
                s.source_depth += 1;
                let caller_line = s.current_line;
                let previous_line_source = std::mem::take(&mut s.line_source);
                let previous_line_base = s.line_base;
                let previous_current_line = s.current_line;
                s.source_frames.push(path.to_owned());
                s.function_frames.push(None);
                if s.extdebug && s.argument_base.is_none() { s.argument_base = Some(caller_args); }
                s.argument_frames.push(s.extdebug.then(|| source_args.iter().map(|arg| (*arg).to_owned()).collect()));
                s.call_lines.push(caller_line);
                let result = (|| {
                    for unit in &program.commands {
                        set_line_context(s, unit.span.slice(script.as_bytes()), unit.line);
                        self.list(s, unit.list(), stdin, out)?;
                        if s.exit || s.returning || s.loop_control.is_some() { break; }
                    }
                    Ok(())
                })();
                s.source_frames.pop();
                s.function_frames.pop();
                s.argument_frames.pop();
                s.call_lines.pop();
                s.source_depth -= 1;
                s.line_source = previous_line_source;
                s.line_base = previous_line_base;
                s.current_line = previous_current_line;
                s.returning = previous_returning;
                if let Some(previous_args) = previous_args {
                    s.args = previous_args;
                }
                result?;
                s.status
            }
            "eval" => {
                let eval_args = if a.first() == Some(&"--") { &a[1..] } else { a.as_slice() };
                if eval_args.first().is_some_and(|arg| arg.starts_with('-')) {
                    self.host.diagnostic("eval: invalid option\n")?;
                    s.status = 2;
                    return Ok(());
                }
                if eval_args.is_empty() {
                    0
                } else {
                    if s.eval_depth >= 24 { return Err(RESOURCE); }
                    let script = eval_args.join(" ");
                    if script.len() > 64 * 1024 || script.contains('\0') {
                        self.host.diagnostic("eval: invalid or oversized command text\n")?;
                        s.status = 2;
                        return Ok(());
                    }
                    self.charge(script.len())?;
                    let program = match parse_all(script.as_bytes(), Features::EXTGLOB) {
                        Ok(program) => program,
                        Err(_) => {
                            self.host.diagnostic("eval: syntax error\n")?;
                            s.status = 2;
                            return Ok(());
                        }
                    };
                    s.eval_depth += 1;
                    let caller_line = s.current_line;
                    let previous_line_source = std::mem::take(&mut s.line_source);
                    let previous_line_base = s.line_base;
                    let previous_current_line = s.current_line;
                    let result = (|| {
                        for unit in &program.commands {
                            set_line_context(s, unit.span.slice(script.as_bytes()),
                                caller_line.saturating_sub(1).saturating_add(unit.line));
                            self.list(s, unit.list(), stdin, out)?;
                            if s.exit || s.returning || s.loop_control.is_some() { break; }
                        }
                        Ok(())
                    })();
                    s.eval_depth -= 1;
                    s.line_source = previous_line_source;
                    s.line_base = previous_line_base;
                    s.current_line = previous_current_line;
                    result?;
                    s.status
                }
            }
            "pwd" => {
                let mut options = true;
                for argument in a {
                    if options && argument == "--" {
                        options = false;
                        continue;
                    }
                    if options && argument.starts_with('-') && argument.len() > 1 {
                        for option in argument[1..].chars() {
                            if !matches!(option, 'L' | 'P') {
                                return Err(UNSUPPORTED);
                            }
                        }
                        continue;
                    }
                    return Err(UNSUPPORTED);
                }
                let cwd = self.logical_pwd(s)?;
                push(out, &cwd)?;
                push(out, "\n")?;
                0
            }
            "type" => {
                let (mode, names) = match a.first().copied() {
                    Some("-t") => ("terse", &a[1..]),
                    Some("-p") => ("path", &a[1..]),
                    Some("-P") => ("path-only", &a[1..]),
                    Some("--") => ("verbose", &a[1..]),
                    _ => ("verbose", &a[..]),
                };
                let path = s.vars.get("PATH").map_or("/opt/node/bin:/usr/bin:/bin", String::as_str);
                let mut status = 0;
                for name in names {
                    let kind = if mode != "path-only" && s.funcs.contains_key(*name) {
                        Some(("function", None))
                    } else if mode != "path-only" && is_shell_builtin(name) {
                        Some(("builtin", None))
                    } else if mode != "path-only" && matches!(*name,
                        "if" | "then" | "else" | "elif" | "fi" | "case" | "esac"
                            | "for" | "while" | "until" | "do" | "done" | "in" | "function"
                            | "select" | "time" | "[[" | "!" | "{" | "}") {
                        Some(("keyword", None))
                    } else {
                        self.host.resolve_external_at(name, path, &s.cwd)?.map(|resolved| ("file", Some(resolved)))
                    };
                    if let Some((kind, file)) = kind {
                        if mode == "terse" {
                            push(out, kind)?;
                            push(out, "\n")?;
                        } else if mode == "path" {
                            if let Some(file) = file { push(out, &file)?; push(out, "\n")?; }
                        } else if mode == "path-only" {
                            if let Some(file) = file { push(out, &file)?; push(out, "\n")?; }
                        } else {
                            match kind {
                                "function" => {
                                    push(out, &format!("{name} is a function\n{name} () \n"))?;
                                    push(out, s.funcs.get(*name).ok_or(UNSUPPORTED)?)?;
                                    if !out.ends_with('\n') { push(out, "\n")?; }
                                }
                                "builtin" => push(out, &format!("{name} is a shell builtin\n"))?,
                                "keyword" => push(out, &format!("{name} is a shell keyword\n"))?,
                                "file" => push(out, &format!("{name} is {}\n", file.as_deref().unwrap_or_default()))?,
                                _ => return Err(UNSUPPORTED),
                            }
                        }
                    } else {
                        status = 1;
                        if mode != "terse" && mode != "path" && mode != "path-only" {
                            self.host.diagnostic(&format!("type: {name}: not found\n"))?;
                        }
                    }
                }
                status
            }
            "command" => {
                let mut path_only = false;
                let mut verbose = false;
                let mut standard_path = false;
                let mut index = 0;
                let mut scan_options = true;
                while let Some(argument) = a.get(index) {
                    if scan_options && *argument == "--" {
                        scan_options = false;
                        index += 1;
                        continue;
                    }
                    if scan_options && argument.starts_with('-') && argument.len() > 1 {
                        for option in argument[1..].chars() {
                            match option {
                                'v' => path_only = true,
                                'V' => verbose = true,
                                'p' => standard_path = true,
                                _ => return Err(UNSUPPORTED),
                            }
                        }
                        index += 1;
                        continue;
                    }
                    break;
                }
                if !path_only && !verbose {
                    if index == a.len() {
                        s.status = 0;
                        return Ok(());
                    }
                    return Err(UNSUPPORTED);
                }
                let names = &a[index..];
                let path = if standard_path {
                    "/bin:/usr/bin"
                } else {
                    s.vars.get("PATH").map_or("/opt/node/bin:/usr/bin:/bin", String::as_str)
                };
                let mut status = if verbose { 0 } else { u8::from(!names.is_empty()) };
                for name in names {
                    let kind = if s.funcs.contains_key(*name) {
                        Some(("function", None))
                    } else if is_shell_builtin(name) {
                        Some(("builtin", None))
                    } else if matches!(*name,
                        "if" | "then" | "else" | "elif" | "fi" | "case" | "esac"
                            | "for" | "while" | "until" | "do" | "done" | "in" | "function"
                            | "select" | "time" | "[[" | "!" | "{" | "}") {
                        Some(("keyword", None))
                    } else {
                        self.host.resolve_external_at(name, path, &s.cwd)?.map(|resolved| ("file", Some(resolved)))
                    };
                    if let Some((kind, file)) = kind {
                        if verbose {
                            match kind {
                                "function" => push(out, &format!("{name} is a function\n"))?,
                                "builtin" => push(out, &format!("{name} is a shell builtin\n"))?,
                                "keyword" => push(out, &format!("{name} is a shell keyword\n"))?,
                                "file" => push(out, &format!("{name} is {}\n", file.as_deref().unwrap_or_default()))?,
                                _ => return Err(UNSUPPORTED),
                            }
                        } else if let Some(file) = file {
                            push(out, &file)?;
                            push(out, "\n")?;
                        } else {
                            push(out, name)?;
                            push(out, "\n")?;
                        }
                        status = 0;
                    } else if verbose {
                        self.host.diagnostic(&format!("{name}: not found\n"))?;
                        status = 1;
                    }
                }
                status
            }
            "exit" => {
                s.exit = true;
                match a.as_slice() {
                    [] => s.status,
                    [n] => n.parse().map_err(|_| UNSUPPORTED)?,
                    _ => return Err(UNSUPPORTED),
                }
            }
            "return" => {
                if s.locals.is_empty() && s.source_depth == 0 {
                    return Err(UNSUPPORTED);
                }
                let status = match a.as_slice() {
                    [] => s.status,
                    [n] => n.parse::<i64>().map_err(|_| UNSUPPORTED)? as u8,
                    _ => return Err(UNSUPPORTED),
                };
                s.returning = true;
                status
            }
            "break" | "continue" => {
                if s.loop_depth == 0 {
                    return Err(UNSUPPORTED);
                }
                let levels = match a.as_slice() {
                    [] => 1,
                    [n] => n.parse::<u32>().map_err(|_| UNSUPPORTED)?,
                    _ => return Err(UNSUPPORTED),
                };
                if levels == 0 {
                    return Err(UNSUPPORTED);
                }
                if levels as usize > s.loop_depth {
                    return Err(UNSUPPORTED);
                }
                s.loop_control = Some(if name == "break" {
                    LoopControl::Break(levels)
                } else {
                    LoopControl::Continue(levels)
                });
                0
            }
            "echo" => {
                let (mut no_nl, mut escapes) = (false, false);
                let mut first_value = 0;
                while let Some(option) = a.get(first_value).filter(|value| {
                    value.starts_with('-')
                        && value.len() > 1
                        && value[1..].chars().all(|flag| matches!(flag, 'n' | 'e' | 'E'))
                }) {
                    for flag in option[1..].chars() {
                        match flag {
                            'n' => no_nl = true,
                            'e' => escapes = true,
                            'E' => escapes = false,
                            _ => unreachable!(),
                        }
                    }
                    first_value += 1;
                }
                let value = a[first_value..].join(" ");
                let (value, stopped) = if escapes {
                    expand_echo_escapes(&value)?
                } else {
                    (value, false)
                };
                push(out, &value)?;
                if !no_nl && !stopped {
                    push(out, "\n")?
                }
                0
            }
            "printf" => {
                let (variable, format_index) = if a.first() == Some(&"-v") {
                    let Some(target) = a.get(1) else { return Err(UNSUPPORTED) };
                    let (variable, index) = if let Some(open) = target.find('[') {
                        if !target.ends_with(']') || target[open + 1..target.len() - 1].contains('[') {
                            return Err(UNSUPPORTED);
                        }
                        let index = target[open + 1..target.len() - 1]
                            .parse::<usize>()
                            .map_err(|_| UNSUPPORTED)?;
                        if index >= MAX_ARRAY_ELEMENTS { return Err(RESOURCE); }
                        (&target[..open], Some(index))
                    } else {
                        (*target, None)
                    };
                    let bytes = variable.as_bytes();
                    if bytes.is_empty()
                        || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                        || !bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
                    {
                        return Err(UNSUPPORTED);
                    }
                    (Some((variable.to_owned(), index)), 2)
                } else {
                    (None, 0)
                };
                let Some(fmt) = a.get(format_index).copied() else {
                    return Err(UNSUPPORTED);
                };
                let values = &a[format_index + 1..];
                let bytes = fmt.as_bytes();
                let mut arg_index = 0;
                let mut rendered = String::new();
                let mut stop = false;
                loop {
                    let pass_start = arg_index;
                    let pass_output_start = rendered.len();
                    let mut i = 0;
                    while i < bytes.len() {
                        if bytes[i] == b'\\' {
                            let (decoded, used, _) = printf_escape(&fmt[i + 1..], false)?;
                            rendered.push_str(&decoded);
                            i += 1 + used;
                            if rendered.len() > LIMIT {
                                return Err(RESOURCE);
                            }
                            continue;
                        }
                        if bytes[i] != b'%' {
                            let character = fmt[i..].chars().next().ok_or(UNSUPPORTED)?;
                            rendered.push(character);
                            i += character.len_utf8();
                            if rendered.len() > LIMIT {
                                return Err(RESOURCE);
                            }
                            continue;
                        }
                        i += 1;
                        if bytes.get(i) == Some(&b'%') {
                            rendered.push('%');
                            i += 1;
                            if rendered.len() > LIMIT {
                                return Err(RESOURCE);
                            }
                            continue;
                        }
                        let mut left = false;
                        let mut plus = false;
                        let mut space = false;
                        let mut alternate = false;
                        let mut zero = false;
                        while let Some(flag) = bytes.get(i) {
                            match flag {
                                b'-' => left = true,
                                b'+' => plus = true,
                                b' ' => space = true,
                                b'#' => alternate = true,
                                b'0' => zero = true,
                                _ => break,
                            }
                            i += 1;
                        }
                        let width_start = i;
                        let width = if bytes.get(i) == Some(&b'*') {
                            i += 1;
                            let raw = values.get(arg_index).copied().unwrap_or("");
                            arg_index = arg_index.saturating_add(1);
                            let width = if raw.is_empty() { 0 } else { raw.parse::<i64>().map_err(|_| UNSUPPORTED)? };
                            if width < 0 { left = true; }
                            usize::try_from(width.unsigned_abs()).map_err(|_| RESOURCE)?
                        } else {
                            while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                                i += 1;
                            }
                            if width_start == i { 0 } else { fmt[width_start..i].parse::<usize>().map_err(|_| RESOURCE)? }
                        };
                        if width > LIMIT {
                            return Err(RESOURCE);
                        }
                        let precision = if bytes.get(i) == Some(&b'.') {
                            i += 1;
                            if bytes.get(i) == Some(&b'*') {
                                i += 1;
                                let raw = values.get(arg_index).copied().unwrap_or("");
                                arg_index = arg_index.saturating_add(1);
                                if raw.is_empty() { Some(0) } else {
                                    let precision = raw.parse::<i64>().map_err(|_| UNSUPPORTED)?;
                                    if precision < 0 { None } else {
                                        let precision = usize::try_from(precision).map_err(|_| RESOURCE)?;
                                        if precision > LIMIT { return Err(RESOURCE); }
                                        Some(precision)
                                    }
                                }
                            } else {
                                let start = i;
                                while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                                    i += 1;
                                }
                                if start == i { Some(0) } else {
                                    let value = fmt[start..i].parse::<usize>().map_err(|_| RESOURCE)?;
                                    if value > LIMIT { return Err(RESOURCE); }
                                    Some(value)
                                }
                            }
                        } else {
                            None
                        };
                        while bytes.get(i).is_some_and(|modifier| b"hjlLtz".contains(modifier)) {
                            i += 1;
                        }
                        let conversion = *bytes.get(i).ok_or(UNSUPPORTED)?;
                        i += 1;
                        let value = values.get(arg_index).copied().unwrap_or("");
                        arg_index = arg_index.saturating_add(1);
                        if conversion == b'n' {
                            if !value.is_empty() {
                                let name = value.as_bytes();
                                if !((name[0] == b'_' || name[0].is_ascii_alphabetic())
                                    && name[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
                                ) {
                                    return Err(UNSUPPORTED);
                                }
                                s.arrays.remove(value);
                                s.vars.insert(value.to_owned(), (rendered.len() - pass_output_start).to_string());
                            }
                            continue;
                        }
                        if matches!(conversion, b's' | b'c' | b'b' | b'q') {
                            let (mut body, stop_after) = if conversion == b'b' {
                                expand_printf_b(value)?
                            } else if conversion == b'q' {
                                (quote_for_printf(value, alternate), false)
                            } else if conversion == b'c' {
                                (value.chars().next().map_or_else(|| "\0".to_owned(), |ch| ch.to_string()), false)
                            } else {
                                (value.to_owned(), false)
                            };
                            if let Some(limit) = precision {
                                if conversion == b'b' || conversion == b'q' {
                                    let mut end = 0;
                                    for character in body.chars() {
                                        if end + character.len_utf8() > limit {
                                            break;
                                        }
                                        end += character.len_utf8();
                                    }
                                    body.truncate(end);
                                } else {
                                    body = body.chars().take(limit).collect();
                                }
                            }
                            let size = if conversion == b'b' || conversion == b'q' {
                                body.len()
                            } else {
                                body.chars().count()
                            };
                            let padding = " ".repeat(width.saturating_sub(size));
                            if left {
                                rendered.push_str(&body);
                                rendered.push_str(&padding);
                            } else {
                                rendered.push_str(&padding);
                                rendered.push_str(&body);
                            }
                            if rendered.len() > LIMIT {
                                return Err(RESOURCE);
                            }
                            if stop_after {
                                stop = true;
                                break;
                            }
                            continue;
                        }
                        if matches!(conversion, b'e' | b'E' | b'f' | b'F' | b'g' | b'G' | b'a' | b'A') {
                            let (number, consumed, range_error) = printf_float::strtod(value.as_bytes());
                            if consumed != value.len() || range_error {
                                return Err(UNSUPPORTED);
                            }
                            let body = printf_float::format(number.abs(), conversion, alternate, precision);
                            let sign = if number.is_sign_negative() {
                                "-"
                            } else if plus {
                                "+"
                            } else if space {
                                " "
                            } else {
                                ""
                            };
                            let mut field = String::with_capacity(sign.len() + body.len());
                            field.push_str(sign);
                            field.push_str(&body);
                            let padding = width.saturating_sub(field.len());
                            if left {
                                rendered.push_str(&field);
                                rendered.push_str(&" ".repeat(padding));
                            } else if zero && number.is_finite() {
                                let prefix_len = sign.len() + usize::from(body.starts_with("0x") || body.starts_with("0X")) * 2;
                                rendered.push_str(&field[..prefix_len]);
                                rendered.push_str(&"0".repeat(padding));
                                rendered.push_str(&field[prefix_len..]);
                            } else {
                                rendered.push_str(&" ".repeat(padding));
                                rendered.push_str(&field);
                            }
                            if rendered.len() > LIMIT {
                                return Err(RESOURCE);
                            }
                            continue;
                        }
                        if !matches!(conversion, b'd' | b'i' | b'u' | b'o' | b'x' | b'X') {
                            return Err(UNSUPPORTED);
                        }
                        let signed = matches!(conversion, b'd' | b'i');
                        let parsed = value.parse::<i64>().map_err(|_| UNSUPPORTED)?;
                        let negative = signed && parsed < 0;
                        let number = if signed {
                            parsed.unsigned_abs()
                        } else {
                            parsed as u64
                        };
                        let mut digits = match conversion {
                            b'o' => format!("{number:o}"),
                            b'x' => format!("{number:x}"),
                            b'X' => format!("{number:X}"),
                            _ => number.to_string(),
                        };
                        if precision == Some(0) && number == 0 {
                            digits.clear();
                        }
                        if let Some(minimum) = precision {
                            if digits.len() < minimum {
                                digits.insert_str(0, &"0".repeat(minimum - digits.len()));
                            }
                        }
                        let sign = if negative {
                            "-"
                        } else if signed && plus {
                            "+"
                        } else if signed && space {
                            " "
                        } else {
                            ""
                        };
                        let prefix = match conversion {
                            b'o' if alternate && !digits.starts_with('0') => "0",
                            b'x' if alternate && number != 0 => "0x",
                            b'X' if alternate && number != 0 => "0X",
                            _ => "",
                        };
                        let base_len = sign.len() + prefix.len() + digits.len();
                        let pad_len = width.saturating_sub(base_len);
                        if left {
                            rendered.push_str(sign);
                            rendered.push_str(prefix);
                            rendered.push_str(&digits);
                            rendered.push_str(&" ".repeat(pad_len));
                        } else if zero && precision.is_none() {
                            rendered.push_str(sign);
                            rendered.push_str(prefix);
                            rendered.push_str(&"0".repeat(pad_len));
                            rendered.push_str(&digits);
                        } else {
                            rendered.push_str(&" ".repeat(pad_len));
                            rendered.push_str(sign);
                            rendered.push_str(prefix);
                            rendered.push_str(&digits);
                        }
                        if rendered.len() > LIMIT {
                            return Err(RESOURCE);
                        }
                    }
                    if stop || arg_index == pass_start || arg_index >= values.len() {
                        break;
                    }
                }
                if let Some(variable) = variable {
                    let (name, index) = variable;
                    if let Some(index) = index {
                        let array = s.arrays.entry(name.clone()).or_default();
                        array.resize(array.len().max(index + 1), None);
                        array[index] = Some(rendered);
                        s.vars.remove(&name);
                    } else if let Some(array) = s.arrays.get_mut(&name) {
                        array.resize(array.len().max(1), None);
                        array[0] = Some(rendered);
                    } else {
                        s.vars.insert(name, rendered);
                    }
                } else {
                    push(out, &rendered)?;
                }
                0
            }
            "test" | "[" => {
                let expr = if name == "[" {
                    a.strip_suffix(&["]"]).ok_or(UNSUPPORTED)?
                } else {
                    &a
                };
                let yes = match expr {
                    [] => false,
                    [v] | ["-n", v] => !v.is_empty(),
                    ["-z", v] => v.is_empty(),
                    ["-e", path] => self.host.file_test(&self.workspace_path(s, path)?, FileTest::Exists)?,
                    ["-f", path] => self.host.file_test(&self.workspace_path(s, path)?, FileTest::RegularFile)?,
                    ["-d", path] => self.host.file_test(&self.workspace_path(s, path)?, FileTest::Directory)?,
                    ["-s", path] => self.host.file_test(&self.workspace_path(s, path)?, FileTest::NonEmpty)?,
                    ["-v", target] => {
                        if let Ok(index) = target.parse::<usize>() {
                            index <= s.args.len()
                        } else if target.contains('[') {
                            Self::variable_is_set(s, target)?
                        } else if !Self::is_valid_variable_name(target) {
                            return Err(UNSUPPORTED);
                        } else if s.vars.contains_key(*target) {
                            true
                        } else {
                            s.arrays.get(*target)
                                .and_then(|array| array.first())
                                .is_some_and(Option::is_some)
                        }
                    }
                    [l, "=" | "==", r] => l == r,
                    [l, "!=", r] => l != r,
                    [l, op, r] => {
                        let l = l.parse::<i64>().map_err(|_| UNSUPPORTED)?;
                        let r = r.parse::<i64>().map_err(|_| UNSUPPORTED)?;
                        match *op {
                            "-eq" => l == r,
                            "-ne" => l != r,
                            "-lt" => l < r,
                            "-gt" => l > r,
                            "-le" => l <= r,
                            "-ge" => l >= r,
                            _ => return Err(UNSUPPORTED),
                        }
                    }
                    _ => return Err(UNSUPPORTED),
                };
                u8::from(!yes)
            }
            "unset" => {
                let mut unset_functions = false;
                let mut unset_variables = false;
                let mut index = 0;
                let mut scan_options = true;
                while let Some(argument) = a.get(index) {
                    if scan_options && *argument == "--" {
                        scan_options = false;
                        index += 1;
                        continue;
                    }
                    if scan_options && argument.starts_with('-') && argument.len() > 1 {
                        for option in argument[1..].chars() {
                            match option {
                                'f' => unset_functions = true,
                                'v' => unset_variables = true,
                                _ => return Err(UNSUPPORTED),
                            }
                        }
                        index += 1;
                        continue;
                    }
                    break;
                }
                if unset_functions && unset_variables {
                    1
                } else {
                    for target in &a[index..] {
                        if unset_functions {
                            let bytes = target.as_bytes();
                            if bytes.is_empty() || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                                || !bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric()) {
                                return Err(UNSUPPORTED);
                            }
                            s.funcs.remove(*target);
                            s.function_sources.remove(*target);
                            s.function_body_first_lines.remove(*target);
                            continue;
                        }
                        if let Some((name, subscript)) = target.split_once('[') {
                            let Some(subscript) = subscript.strip_suffix(']') else {
                                return Err(UNSUPPORTED);
                            };
                            let bytes = name.as_bytes();
                            let valid = !bytes.is_empty()
                                && (bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                                && bytes[1..]
                                    .iter()
                                    .all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric());
                            if !valid {
                                return Err(UNSUPPORTED);
                            }
                            if subscript == "@" || subscript == "*" {
                                if s.vars.contains_key(name) {
                                    return Err(UNSUPPORTED);
                                }
                                if let Some(array) = s.arrays.get_mut(name) {
                                    array.clear();
                                }
                                continue;
                            }
                            let index = subscript.parse::<usize>().map_err(|_| UNSUPPORTED)?;
                            if index >= MAX_ARRAY_ELEMENTS {
                                return Err(RESOURCE);
                            }
                            if let Some(array) = s.arrays.get_mut(name) {
                                if let Some(value) = array.get_mut(index) {
                                    *value = None;
                                }
                            } else if index == 0 && s.vars.remove(name).is_some() {
                                // Bash treats scalar[0] as the scalar itself.
                            } else if s.vars.contains_key(name) {
                                return Err(UNSUPPORTED);
                            }
                        } else {
                            let bytes = target.as_bytes();
                            if bytes.is_empty()
                                || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                                || !bytes[1..]
                                    .iter()
                                    .all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
                            {
                                return Err(UNSUPPORTED);
                            }
                            let removed_variable = s.vars.remove(*target).is_some()
                                || s.arrays.remove(*target).is_some();
                            s.exported.remove(*target);
                            if !unset_variables && !removed_variable {
                                s.funcs.remove(*target);
                                s.function_sources.remove(*target);
                            }
                        }
                    }
                    0
                }
            }
            "shift" => {
                // OMP's vars::shift uses the same positional-parameter drain and bounds rule.
                let count = if a.first() == Some(&"--") { &a[1..] } else { &a[..] };
                let count = match count {
                    [] => 1,
                    [n] => n.parse::<usize>().map_err(|_| UNSUPPORTED)?,
                    _ => return Err(UNSUPPORTED),
                };
                if count > s.args.len() {
                    1
                } else {
                    s.args.drain(..count);
                    0
                }
            }
            "export" => {
                let (remove, declarations) = if a.first() == Some(&"-n") {
                    (true, &a[1..])
                } else if a.first() == Some(&"--") {
                    (false, &a[1..])
                } else { (false, &a[..]) };
                if declarations.is_empty() { return Err(UNSUPPORTED); }
                for declaration in declarations {
                    let (name, value) = declaration.split_once('=').map_or((*declaration, None), |(name, value)| (name, Some(value)));
                    let bytes = name.as_bytes();
                    if bytes.is_empty() || !(bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                        || !bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric()) {
                        return Err(UNSUPPORTED);
                    }
                    if let Some(value) = value {
                        s.arrays.remove(name);
                        s.vars.insert(name.to_owned(), value.to_owned());
                    }
                    if remove { s.exported.remove(name); } else { s.exported.insert(name.to_owned()); }
                }
                0
            }
            "set" => {
                if a.as_slice() == ["-o"] || a.as_slice() == ["+o"] {
                    const OPTIONS: &[&str] = &["braceexpand", "errexit", "noglob", "noclobber", "nounset", "pipefail"];
                    for name in OPTIONS {
                        let enabled = match *name {
                            "braceexpand" => s.braceexpand,
                            "errexit" => s.errexit,
                            "noglob" => s.noglob,
                            "noclobber" => s.noclobber,
                            "nounset" => s.nounset,
                            "pipefail" => s.pipefail,
                            _ => unreachable!(),
                        };
                        if a[0] == "-o" {
                            push(out, &format!("{name:<15}\t{}\n", if enabled { "on" } else { "off" }))?;
                        } else {
                            push(out, &format!("set {}o {name}\n", if enabled { '-' } else { '+' }))?;
                        }
                    }
                    0
                } else {
                let mut index = 0;
                let mut changes = Vec::new();
                let mut positional = None;
                while index < a.len() {
                    let option = a[index];
                    if option == "--" {
                        positional = Some(&a[index + 1..]);
                        break;
                    }
                    let (enabled, flags) = if let Some(flags) = option.strip_prefix('-') {
                        (true, flags)
                    } else if let Some(flags) = option.strip_prefix('+') {
                        (false, flags)
                    } else {
                        positional = Some(&a[index..]);
                        break;
                    };
                    if flags.is_empty() { return Err(UNSUPPORTED); }
                    index += 1;
                    for flag in flags.chars() {
                        if flag == 'o' {
                            let name = *a.get(index).ok_or(UNSUPPORTED)?;
                            if name.starts_with('-') || name.starts_with('+') { return Err(UNSUPPORTED); }
                            index += 1;
                            changes.push((name, enabled));
                        } else {
                            let name = match flag {
                                'e' => "errexit",
                                'u' => "nounset",
                                'f' => "noglob",
                                'C' => "noclobber",
                                'B' => "braceexpand",
                                _ => return Err(UNSUPPORTED),
                            };
                            changes.push((name, enabled));
                        }
                    }
                }
                if positional.is_some_and(|values| values.len() > MAX_ARRAY_ELEMENTS) { return Err(RESOURCE); }
                for (name, enabled) in changes {
                    match name {
                        "errexit" => s.errexit = enabled,
                        "nounset" => s.nounset = enabled,
                        "noglob" => s.noglob = enabled,
                        "noclobber" => s.noclobber = enabled,
                        "braceexpand" => s.braceexpand = enabled,
                        "pipefail" => s.pipefail = enabled,
                        _ => return Err(UNSUPPORTED),
                    }
                }
                if let Some(values) = positional { s.args = values.iter().map(|value| (*value).to_owned()).collect(); }
                0
                }
            }
            "getopts" => {
                let arguments = if a.first() == Some(&"--") { &a[1..] } else { &a[..] };
                if arguments.len() < 2 || arguments.first().is_some_and(|arg| arg.starts_with('-')) {
                    return Err(UNSUPPORTED);
                }
                let spec = arguments[0];
                let target = arguments[1];
                let target_bytes = target.as_bytes();
                if target_bytes.is_empty()
                    || !(target_bytes[0] == b'_' || target_bytes[0].is_ascii_alphabetic())
                    || !target_bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric()) {
                    return Err(UNSUPPORTED);
                }
                let silent = spec.starts_with(':');
                let spec = if silent { &spec[1..] } else { spec };
                let operands = if arguments.len() > 2 {
                    arguments[2..].iter().map(|value| (*value).to_owned()).collect::<Vec<_>>()
                } else {
                    s.args.clone()
                };
                let (found, optind) = getopts::scan(spec, &operands, s.vars.get("OPTIND").map(String::as_str), &mut s.getopts);
                s.vars.insert("OPTIND".to_owned(), optind);
                match found {
                    getopts::Found::End => {
                        s.vars.insert(target.to_owned(), "?".to_owned());
                        s.vars.remove("OPTARG");
                        1
                    }
                    getopts::Found::Invalid(letter) => {
                        s.vars.insert(target.to_owned(), "?".to_owned());
                        if silent { s.vars.insert("OPTARG".to_owned(), char::from(letter).to_string()); }
                        else { s.vars.remove("OPTARG"); }
                        0
                    }
                    getopts::Found::Missing(letter) => {
                        if silent {
                            s.vars.insert(target.to_owned(), ":".to_owned());
                            s.vars.insert("OPTARG".to_owned(), char::from(letter).to_string());
                        } else {
                            s.vars.insert(target.to_owned(), "?".to_owned());
                            s.vars.remove("OPTARG");
                        }
                        0
                    }
                    getopts::Found::Opt(letter, argument) => {
                        s.vars.insert(target.to_owned(), char::from(letter).to_string());
                        if let Some(argument) = argument { s.vars.insert("OPTARG".to_owned(), argument); }
                        else { s.vars.remove("OPTARG"); }
                        0
                    }
                }
            }
            "shopt" => {
                let (mode, options) = match a.split_first() {
                    Some((mode, options)) if matches!(*mode, "-s" | "-u" | "-q") && !options.is_empty() => (*mode, options),
                    Some((mode, options)) if *mode == "-p" => ("-p", options),
                    _ => return Err(UNSUPPORTED),
                };
                const SUPPORTED: &[&str] = &["dotglob", "extdebug", "extglob", "failglob", "globstar", "inherit_errexit", "nocaseglob", "nocasematch", "nullglob", "sourcepath"];
                let listed: Vec<&str> = if mode == "-p" && options.is_empty() {
                    SUPPORTED.to_vec()
                } else {
                    options.to_vec()
                };
                let mut enabled = true;
                for option in listed.iter() {
                    let state = match *option {
                        "extglob" => &mut s.extglob,
                        "extdebug" => &mut s.extdebug,
                        "sourcepath" => &mut s.sourcepath,
                        "nullglob" => &mut s.nullglob,
                        "failglob" => &mut s.failglob,
                        "dotglob" => &mut s.dotglob,
                        "nocaseglob" => &mut s.nocaseglob,
                        "nocasematch" => &mut s.nocasematch,
                        "globstar" => &mut s.globstar,
                        "inherit_errexit" => &mut s.inherit_errexit,
                        _ => return Err(UNSUPPORTED),
                    };
                    match mode {
                        "-s" => *state = true,
                        "-u" => *state = false,
                        "-q" => enabled &= *state,
                        "-p" => {
                            push(out, &format!("shopt -{} {}\n", if *state { 's' } else { 'u' }, option))?;
                            enabled &= *state;
                        }
                        _ => unreachable!(),
                    }
                }
                if matches!(mode, "-q" | "-p") { u8::from(!enabled) } else { 0 }
            },
            "local" => {
                if s.locals.is_empty() || a.is_empty() {
                    return Err(UNSUPPORTED);
                }
                let mut indexed_array = false;
                for declaration in a {
                    if declaration == "-a" {
                        indexed_array = true;
                        continue;
                    }
                    if declaration.starts_with('-') {
                        return Err(UNSUPPORTED);
                    }
                    let (name, value) = declaration.split_once('=').map_or((declaration, None), |(name, value)| (name, Some(value)));
                    let bytes = name.as_bytes();
                    let valid = !bytes.is_empty()
                        && (bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                        && bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric());
                    if !valid {
                        return Err(UNSUPPORTED);
                    }
                    if !s.locals.last().unwrap().contains_key(name) {
                        let saved = SavedBinding {
                            scalar: s.vars.remove(name),
                            array: s.arrays.remove(name),
                            exported: s.exported.contains(name),
                        };
                        s.locals.last_mut().unwrap().insert(name.to_owned(), saved);
                    } else {
                        s.vars.remove(name);
                        s.arrays.remove(name);
                    }
                    if let Some(value) = value {
                        if indexed_array {
                            s.arrays.insert(name.to_owned(), vec![Some(value.to_owned())]);
                        } else {
                            s.vars.insert(name.to_owned(), value.to_owned());
                        }
                    } else if indexed_array {
                        s.arrays.insert(name.to_owned(), Vec::new());
                    }
                }
                0
            }
            "mapfile" | "readarray" => {
                let options = mapfile::parse(&a)?;
                let mut array = if options.clear {
                    Vec::new()
                } else {
                    s.arrays.remove(&options.name).unwrap_or_default()
                };
                if options.callback.is_some() {
                    s.vars.remove(&options.name);
                    s.arrays.insert(options.name.clone(), array);
                    mapfile::skip(stdin, &mut s.stdin_offset, &options)?;
                    let max_lines = options
                        .count
                        .unwrap_or(MAX_ARRAY_ELEMENTS.saturating_sub(options.origin));
                    let mut line_number = 0usize;
                    while line_number < max_lines {
                        let to_callback = options.quantum - line_number % options.quantum;
                        let want = to_callback.min(max_lines - line_number);
                        let (lines, eof) = mapfile::read_batch(
                            stdin,
                            &mut s.stdin_offset,
                            &options,
                            line_number,
                            want,
                        )?;
                        self.charge(lines.iter().map(|(_, line)| line.len()).sum())?;
                        if lines.is_empty() {
                            break;
                        }
                        let read_count = lines.len();
                        for (index, value) in lines {
                            line_number += 1;
                            if line_number % options.quantum == 0 {
                                let script = format!(
                                    "{} {} {}\n",
                                    options.callback.as_deref().unwrap_or_default(),
                                    index,
                                    quote_for_printf(&value, true),
                                );
                                self.eval_source(s, &script, stdin, out)?;
                                if s.exit {
                                    break;
                                }
                            }
                            array = s.arrays.remove(&options.name).unwrap_or_default();
                            array.resize(array.len().max(index + 1), None);
                            array[index] = Some(value);
                            s.vars.remove(&options.name);
                            s.arrays.insert(options.name.clone(), array);
                        }
                        if s.exit || eof || read_count < want {
                            break;
                        }
                    }
                    if options.count.is_none() && line_number == max_lines {
                        let (extra, _) = mapfile::read_batch(
                            stdin,
                            &mut s.stdin_offset,
                            &options,
                            line_number,
                            1,
                        )?;
                        if !extra.is_empty() {
                            return Err(RESOURCE);
                        }
                    }
                } else {
                    let lines = mapfile::read(stdin, &mut s.stdin_offset, &options)?;
                    self.charge(lines.iter().map(|(_, line)| line.len()).sum())?;
                    for (index, value) in lines {
                        array.resize(array.len().max(index + 1), None);
                        array[index] = Some(value);
                    }
                    s.vars.remove(&options.name);
                    s.arrays.insert(options.name, array);
                }
                0
            }
            "read" => {
                let mut raw = false;
                let mut array_name = None;
                let mut delimiter = Some('\n');
                let mut char_limit = None;
                let mut exact = false;
                let mut timeout_zero = false;
                let mut names_index = 0;
                while let Some(option) = a.get(names_index) {
                    if *option == "--" {
                        names_index += 1;
                        break;
                    }
                    if *option == "-" || !option.starts_with('-') { break; }
                    let bytes = option.as_bytes();
                    if bytes.len() < 2 { break; }
                    names_index += 1;
                    let mut option_index = 1;
                    while option_index < bytes.len() {
                        let flag = bytes[option_index];
                        if matches!(flag, b'a' | b'd' | b'i' | b'n' | b'N' | b'p' | b't' | b'u') {
                            let value = if option_index + 1 < bytes.len() {
                                std::str::from_utf8(&bytes[option_index + 1..]).map_err(|_| UNSUPPORTED)?
                            } else {
                                let value = a.get(names_index).ok_or(UNSUPPORTED)?;
                                names_index += 1;
                                *value
                            };
                            match flag {
                                b'a' => array_name = Some(value),
                                b'd' => delimiter = Some(value.chars().next().unwrap_or('\0')),
                                b'i' | b'p' => { let _ = value; }
                                b't' => {
                                    let seconds = value.parse::<f64>().map_err(|_| UNSUPPORTED)?;
                                    if !seconds.is_finite() || seconds < 0.0 { return Err(UNSUPPORTED); }
                                    timeout_zero = seconds == 0.0;
                                }
                                b'u' => {
                                    if value.parse::<u32>().map_err(|_| UNSUPPORTED)? != 0 {
                                        return Err(UNSUPPORTED);
                                    }
                                }
                                b'n' | b'N' => {
                                    let count = value.parse::<usize>().map_err(|_| UNSUPPORTED)?;
                                    if count > LIMIT { return Err(RESOURCE); }
                                    char_limit = Some(count);
                                    exact |= flag == b'N';
                                }
                                _ => unreachable!(),
                            }
                            break;
                        }
                        match flag {
                            b'r' => raw = true,
                            // OMP only applies these flags to interactive TTY input.
                            b's' | b'e' | b'E' => {}
                            _ => return Err(UNSUPPORTED),
                        }
                        option_index += 1;
                    }
                }
                // All Bash Tool input is already available as a bounded byte
                // slice; a zero timeout probes readiness without consuming it.
                if timeout_zero {
                    s.status = 0;
                    return Ok(());
                }
                let names = &a[names_index..];
                if array_name.is_some() && !names.is_empty() {
                    return Err(UNSUPPORTED);
                }
                let default_names = ["REPLY"];
                let has_names = !names.is_empty();
                let names = if has_names { names } else { &default_names[..] };
                for name in names {
                    let bytes = name.as_bytes();
                    let valid = !bytes.is_empty()
                        && (bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                        && bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric());
                    if !valid { return Err(UNSUPPORTED); }
                }
                let start = s.stdin_offset.min(stdin.len());
                s.stdin_offset = start;
                let (line, terminated) = consume_read_input(
                    stdin,
                    &mut s.stdin_offset,
                    raw,
                    if exact { None } else { delimiter },
                    char_limit,
                );
                self.charge(line.len())?;
                let ifs = if exact { "" } else { s.vars.get("IFS").map_or(" \t\n", String::as_str) };
                if let Some(name) = array_name {
                    let bytes = name.as_bytes();
                    let valid = !bytes.is_empty()
                        && (bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
                        && bytes[1..].iter().all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric());
                    if !valid { return Err(UNSUPPORTED); }
                    let values = read_all_fields(&line, ifs, raw)
                        .into_iter()
                        .map(Some)
                        .collect();
                    s.vars.remove(name);
                    s.arrays.insert(name.to_owned(), values);
                } else if !has_names {
                    let value: String = read_chars(&line, raw).into_iter().map(|(c, _)| c).collect();
                    s.arrays.remove("REPLY");
                    s.vars.insert("REPLY".into(), value);
                } else {
                    let values = read_fields(&line, names.len(), ifs, raw);
                    for (name, value) in names.iter().zip(values) {
                        s.arrays.remove(*name);
                        s.vars.insert((*name).to_owned(), value);
                    }
                }
                u8::from(!terminated)
            }
            "cat" => {
                if a.is_empty() {
                    let start = s.stdin_offset.min(stdin.len());
                    let remaining = &stdin[start..];
                    self.charge(remaining.len())?;
                    push(out, remaining)?;
                    s.stdin_offset = stdin.len();
                }
                for path in a {
                    if path.starts_with('-') {
                        return Err(UNSUPPORTED);
                    }
                    self.tick()?;
                    let path = self.workspace_path(s, path)?;
                    let data = self.host.read(&path)?;
                    self.charge(data.len())?;
                    push(out, &data)?;
                }
                0
            }
            "wc" => {
                let start = s.stdin_offset.min(stdin.len());
                let remaining = &stdin[start..];
                let n = match a.as_slice() {
                    ["-l"] => remaining.matches('\n').count(),
                    ["-c"] => remaining.len(),
                    ["-w"] => remaining.split_ascii_whitespace().count(),
                    _ => return Err(UNSUPPORTED),
                };
                s.stdin_offset = stdin.len();
                push(out, &format!("{n}\n"))?;
                0
            }
            _ => {
                let start = s.stdin_offset.min(stdin.len());
                let mut environment: BTreeMap<String, String> = s.exported.iter()
                    .filter_map(|name| s.vars.get(name).map(|value| (name.clone(), value.clone())))
                    .collect();
                environment.extend(prefix_assignments);
                let environment_bytes: usize = environment.iter().map(|(name, value)| name.len() + value.len()).sum();
                if environment_bytes > LIMIT { return Err(RESOURCE); }
                let search_path = s.vars.get("PATH").map_or("/opt/node/bin:/usr/bin:/bin", String::as_str);
                let (data, status) = self.host.external_with_env_and_path_at(
                    &argv,
                    &stdin[start..],
                    &environment,
                    search_path,
                    &s.cwd,
                    s.umask,
                )?;
                s.stdin_offset = stdin.len();
                push(out, &data)?;
                status
            }
        };
        Ok(())
    }
}
