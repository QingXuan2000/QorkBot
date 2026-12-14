// Adapted from OMP crates/shell/src/bash/vm/builtins/mapfile.rs.
// This module adapts OMP's line selection, array-origin, and callback cadence to invocation-local state.
use crate::{MAX_ARRAY_ELEMENTS, RESOURCE, Result, UNSUPPORTED};

#[derive(Debug)]
pub struct Options {
    pub name: String,
    pub delimiter: char,
    pub count: Option<usize>,
    pub origin: usize,
    pub skip: usize,
    pub clear: bool,
    pub chop: bool,
    pub callback: Option<String>,
    pub quantum: usize,
}

pub fn parse(args: &[&str]) -> Result<Options> {
    let mut delimiter = '\n';
    let mut count = None;
    let mut origin = 0usize;
    let mut skip = 0usize;
    let mut clear = true;
    let mut chop = false;
    let mut callback = None;
    let mut quantum = 5000usize;
    let mut index = 0usize;
    while let Some(argument) = args.get(index) {
        if *argument == "--" {
            index += 1;
            break;
        }
        if !argument.starts_with('-') || *argument == "-" {
            break;
        }
        let flags = &argument[1..];
        if flags.is_empty() {
            break;
        }
        let mut chars = flags.char_indices().peekable();
        while let Some((at, flag)) = chars.next() {
            let needs_value = matches!(flag, 'd' | 'n' | 'O' | 's' | 'C' | 'c' | 'u');
            match flag {
                't' => chop = true,
                'd' | 'n' | 'O' | 's' | 'C' | 'c' | 'u' => {
                    let inline = flags
                        .get(at + flag.len_utf8()..)
                        .filter(|value| !value.is_empty());
                    let value = if let Some(value) = inline {
                        value
                    } else {
                        index += 1;
                        *args.get(index).ok_or(UNSUPPORTED)?
                    };
                    if needs_value {
                        match flag {
                            'd' => delimiter = value.chars().next().unwrap_or('\0'),
                            'n' => {
                                let parsed = parse_count(value)?;
                                count = if parsed == 0 { None } else { Some(parsed) };
                            }
                            'O' => {
                                origin = parse_count(value)?;
                                clear = false;
                            }
                            's' => skip = parse_count(value)?,
                            'C' => {
                                if value.is_empty() { return Err(UNSUPPORTED); }
                                callback = Some(value.to_owned());
                            }
                            'c' => {
                                quantum = parse_quantum(value)?;
                            }
                            'u' => {
                                if value.parse::<u32>().ok() != Some(0) {
                                    return Err(UNSUPPORTED);
                                }
                            }
                            _ => unreachable!(),
                        }
                    }
                    if inline.is_some() {
                        break;
                    }
                }
                _ => return Err(UNSUPPORTED),
            }
        }
        index += 1;
    }
    let name = match args.get(index) {
        Some(name) => (*name).to_owned(),
        None => "MAPFILE".to_owned(),
    };
    if !valid_identifier(&name) || args.get(index + 1).is_some() {
        return Err(UNSUPPORTED);
    }
    if origin >= MAX_ARRAY_ELEMENTS {
        return Err(RESOURCE);
    }
    Ok(Options {
        name,
        delimiter,
        count,
        origin,
        skip,
        clear,
        chop,
        callback,
        quantum,
    })
}

fn parse_count(value: &str) -> Result<usize> {
    let parsed = value.parse::<usize>().map_err(|_| UNSUPPORTED)?;
    if parsed > MAX_ARRAY_ELEMENTS {
        return Err(RESOURCE);
    }
    Ok(parsed)
}

fn parse_quantum(value: &str) -> Result<usize> {
    let parsed = value.parse::<u32>().map_err(|_| UNSUPPORTED)?;
    if parsed == 0 {
        return Err(UNSUPPORTED);
    }
    usize::try_from(parsed).map_err(|_| RESOURCE)
}

fn valid_identifier(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && (bytes[0] == b'_' || bytes[0].is_ascii_alphabetic())
        && bytes[1..]
            .iter()
            .all(|byte| *byte == b'_' || byte.is_ascii_alphanumeric())
}

pub fn skip(input: &str, offset: &mut usize, options: &Options) -> Result<()> {
    if *offset > input.len() || !input.is_char_boundary(*offset) {
        return Err(UNSUPPORTED);
    }
    for _ in 0..options.skip {
        let rest = &input[*offset..];
        if rest.is_empty() {
            break;
        }
        if let Some(end) = rest.find(options.delimiter) {
            *offset += end + options.delimiter.len_utf8();
        } else {
            *offset = input.len();
            break;
        }
    }
    Ok(())
}

pub fn read_batch(
    input: &str,
    offset: &mut usize,
    options: &Options,
    first_line: usize,
    limit: usize,
) -> Result<(Vec<(usize, String)>, bool)> {
    if *offset > input.len() || !input.is_char_boundary(*offset) {
        return Err(UNSUPPORTED);
    }
    let mut lines = Vec::new();
    while lines.len() < limit {
        let rest = &input[*offset..];
        if rest.is_empty() {
            break;
        }
        let (end, terminated) = rest
            .find(options.delimiter)
            .map_or((rest.len(), false), |at| {
                (at + options.delimiter.len_utf8(), true)
            });
        let mut line = &rest[..end];
        if options.chop && terminated {
            line = &line[..line.len() - options.delimiter.len_utf8()];
        }
        if let Some(nul) = line.find('\0') {
            line = &line[..nul];
        }
        let array_index = options
            .origin
            .checked_add(first_line)
            .and_then(|index| index.checked_add(lines.len()))
            .ok_or(RESOURCE)?;
        if array_index >= MAX_ARRAY_ELEMENTS {
            return Err(RESOURCE);
        }
        lines.push((array_index, line.to_owned()));
        *offset += end;
        if !terminated {
            break;
        }
    }
    let eof = *offset >= input.len();
    Ok((lines, eof))
}

pub fn read(input: &str, offset: &mut usize, options: &Options) -> Result<Vec<(usize, String)>> {
    skip(input, offset, options)?;
    let limit = options.count.unwrap_or(MAX_ARRAY_ELEMENTS);
    let (lines, eof) = read_batch(input, offset, options, 0, limit)?;
    if options.count.is_none() && !eof {
        return Err(RESOURCE);
    }
    Ok(lines)
}
