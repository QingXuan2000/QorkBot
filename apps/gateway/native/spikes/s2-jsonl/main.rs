#![no_std]
#![no_main]

use core::arch::asm;
use core::ffi::c_void;
use core::panic::PanicInfo;

const MAX_LINE: usize = 256;
const REQUEST: &[u8] = br#"{"type":"probe","protocolVersion":1}"#;
const OK: &[u8] = br#"{"type":"probe.response","protocolVersion":1,"ok":true}"#;
const INVALID: &[u8] = br#"{"type":"probe.error","protocolVersion":1,"code":"invalid_request"}"#;
const TOO_LARGE: &[u8] = br#"{"type":"probe.error","protocolVersion":1,"code":"line_too_large"}"#;

#[panic_handler]
fn panic(_info: &PanicInfo<'_>) -> ! {
    exit(101)
}

#[no_mangle]
pub extern "C" fn _start() -> ! {
    let mut input = [0_u8; MAX_LINE];
    let mut length = 0_usize;
    let mut overflow = false;
    let mut byte = 0_u8;

    loop {
        let count = syscall3(0, 0, &mut byte as *mut u8 as usize, 1);
        if count <= 0 {
            if count == 0 && length == 0 {
                exit(0);
            }
            write_all(INVALID);
            write_all(b"\n");
            exit(2);
        }
        if byte == b'\n' {
            break;
        }
        if length == MAX_LINE {
            overflow = true;
        } else {
            input[length] = byte;
            length += 1;
        }
    }

    let response = if overflow {
        TOO_LARGE
    } else if equals(&input, length, REQUEST) {
        OK
    } else {
        INVALID
    };
    write_all(response);
    write_all(b"\n");
    exit(if overflow || response == INVALID { 2 } else { 0 });
}

fn equals(input: &[u8; MAX_LINE], length: usize, expected: &[u8]) -> bool {
    if length != expected.len() {
        return false;
    }
    let mut index = 0;
    while index < length {
        if input[index] != expected[index] {
            return false;
        }
        index += 1;
    }
    true
}

fn write_all(bytes: &[u8]) {
    let mut offset = 0;
    while offset < bytes.len() {
        let count = syscall3(1, 1, bytes[offset..].as_ptr() as usize, bytes.len() - offset);
        if count <= 0 {
            exit(3);
        }
        offset += count as usize;
    }
}

fn exit(code: i32) -> ! {
    unsafe {
        asm!("syscall", in("rax") 60_usize, in("rdi") code as usize, options(noreturn, nostack));
    }
}

fn syscall3(number: usize, arg1: usize, arg2: usize, arg3: usize) -> isize {
    let result: isize;
    unsafe {
        asm!(
            "syscall",
            inlateout("rax") number as isize => result,
            in("rdi") arg1,
            in("rsi") arg2,
            in("rdx") arg3,
            lateout("rcx") _,
            lateout("r11") _,
            options(nostack, preserves_flags),
        );
    }
    result
}

// The spike intentionally links without libc. Keep compiler-generated memory
// primitives local so the binary has no dynamic loader or libc dependency.
// Volatile operations prevent LLVM from folding the loops back into these calls.
#[no_mangle]
pub unsafe extern "C" fn memset(destination: *mut c_void, value: i32, length: usize) -> *mut c_void {
    let destination = destination.cast::<u8>();
    let mut index = 0;
    while index < length {
        unsafe { destination.add(index).write_volatile(value as u8) };
        index += 1;
    }
    destination.cast::<c_void>()
}

#[no_mangle]
pub unsafe extern "C" fn memcmp(left: *const c_void, right: *const c_void, length: usize) -> i32 {
    let left = left.cast::<u8>();
    let right = right.cast::<u8>();
    let mut index = 0;
    while index < length {
        let left_byte = unsafe { left.add(index).read_volatile() };
        let right_byte = unsafe { right.add(index).read_volatile() };
        if left_byte != right_byte {
            return left_byte as i32 - right_byte as i32;
        }
        index += 1;
    }
    0
}

#[no_mangle]
pub extern "C" fn rust_eh_personality() {}
