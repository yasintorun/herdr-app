//! What runs under a process: its descendants, with each one's memory, CPU
//! time and the TCP ports it listens on. Herdr asks this for an agent's own
//! program, to show the dev servers it started and what they cost.
//!
//! Read straight from the OS: one process table (which already carries each
//! process's parent, memory and CPU time) and the TCP listener tables. A scan
//! starts no process and opens none, so it stays in the tens of milliseconds
//! on a loaded machine with 800 processes: cheap enough to repeat every few
//! seconds for every agent at once. Shelling out to PowerShell and WMI for
//! the same answer took seconds there, and a Toolhelp snapshot plus an
//! OpenProcess per descendant took 300 ms.
//!
//! Windows only so far; elsewhere [`tree`] finds nothing.

/// One process under a root (the root itself included).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    /// The root it was reached from: one of the pids asked for.
    pub root: u32,
    pub pid: u32,
    pub parent: u32,
    /// Executable name, such as `node.exe`.
    pub name: String,
    /// Working set in bytes.
    pub ram_bytes: u64,
    /// Kernel plus user CPU time since it started, in milliseconds.
    pub cpu_ms: u64,
    /// TCP ports it listens on, ascending, each once.
    pub ports: Vec<u16>,
}

/// Every process under each root: the root first, then its descendants
/// breadth-first. A root that is not running gives nothing. With one root
/// below another, the shared processes appear under both.
///
/// A process whose parent has already exited is not found: nothing ties it
/// to the root any more.
pub fn tree(roots: &[u32]) -> Vec<Proc> {
    imp::tree(roots)
}

#[cfg(windows)]
mod imp {
    use super::Proc;
    use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER};

    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;

    /// `MIB_TCPROW_OWNER_PID`.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Row4 {
        state: u32,
        local_addr: u32,
        local_port: u32,
        remote_addr: u32,
        remote_port: u32,
        pid: u32,
    }

    /// `MIB_TCP6ROW_OWNER_PID`.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Row6 {
        local_addr: [u8; 16],
        local_scope: u32,
        local_port: u32,
        remote_addr: [u8; 16],
        remote_scope: u32,
        remote_port: u32,
        state: u32,
        pid: u32,
    }

    /// One address family's listening sockets as (pid, port). The table is a
    /// u32 row count followed by the rows.
    fn listeners_of<R: Copy>(family: u32, owner: impl Fn(&R) -> (u32, u32)) -> Vec<(u32, u16)> {
        let mut size = 0u32;
        // Sockets open and close between the sizing call and the read: ask again when it grew.
        for _ in 0..4 {
            let mut table = vec![0u32; (size as usize).div_ceil(4).max(1)];
            // SAFETY: `table` holds at least `size` bytes, aligned for the table's u32 fields.
            let code = unsafe { GetExtendedTcpTable(table.as_mut_ptr().cast::<c_void>(), &mut size, 0, family, TCP_TABLE_OWNER_PID_LISTENER, 0) };
            if code == ERROR_INSUFFICIENT_BUFFER {
                continue;
            }
            if code != NO_ERROR {
                break;
            }
            let room = (table.len() - 1) * 4 / size_of::<R>();
            let rows = table[1..].as_ptr().cast::<R>();
            return (0..(table[0] as usize).min(room))
                .map(|i| {
                    // SAFETY: row `i` lies inside `table` (bounded by `room`), and R is plain data.
                    let (pid, port) = owner(&unsafe { rows.add(i).read_unaligned() });
                    // The port sits in the low 16 bits, in network byte order.
                    (pid, u16::from_be(port as u16))
                })
                .collect();
        }
        Vec::new()
    }

    fn listeners() -> HashMap<u32, BTreeSet<u16>> {
        let mut ports: HashMap<u32, BTreeSet<u16>> = HashMap::new();
        let v4 = listeners_of::<Row4>(AF_INET, |row| (row.pid, row.local_port));
        let v6 = listeners_of::<Row6>(AF_INET6, |row| (row.pid, row.local_port));
        for (pid, port) in v4.into_iter().chain(v6) {
            ports.entry(pid).or_default().insert(port);
        }
        ports
    }

    // ntdll's process table: what Task Manager reads. One call lists every
    // process with its parent, start time, CPU times and working set, where
    // the documented route (a Toolhelp snapshot, then OpenProcess for each
    // one's times and memory) measured ten times slower.
    #[link(name = "ntdll", kind = "raw-dylib")]
    unsafe extern "system" {
        fn NtQuerySystemInformation(class: u32, information: *mut c_void, length: u32, returned: *mut u32) -> i32;
    }
    const SYSTEM_PROCESS_INFORMATION: u32 = 5;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;

    #[repr(C)]
    struct UnicodeString {
        /// In bytes.
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    /// The start of `SYSTEM_PROCESS_INFORMATION`, unchanged since Vista: winternl.h
    /// names the pid, image name and working set, and calls the rest reserved.
    /// Each entry is followed by its threads; `next_entry_offset` skips them.
    #[repr(C)]
    struct SystemProcess {
        next_entry_offset: u32,
        number_of_threads: u32,
        working_set_private_size: i64,
        hard_fault_count: u32,
        number_of_threads_high_watermark: u32,
        cycle_time: u64,
        /// These three count 100-nanosecond ticks.
        create_time: i64,
        user_time: i64,
        kernel_time: i64,
        image_name: UnicodeString,
        base_priority: i32,
        unique_process_id: usize,
        inherited_from_unique_process_id: usize,
        handle_count: u32,
        session_id: u32,
        unique_process_key: usize,
        peak_virtual_size: usize,
        virtual_size: usize,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
    }

    struct Entry {
        parent: u32,
        name: String,
        created: i64,
        ram_bytes: u64,
        cpu_ms: u64,
    }

    /// pid -> what the process table says of it, for everything running now.
    fn processes() -> HashMap<u32, Entry> {
        // The table's size last time: the first guess for the next call.
        static SIZE: AtomicUsize = AtomicUsize::new(1 << 20);
        let mut bytes = SIZE.load(Ordering::Relaxed);
        for _ in 0..8 {
            let mut table = vec![0u64; bytes.div_ceil(8)];
            let mut returned = 0u32;
            // SAFETY: `table` is writable for the length passed, and 8-aligned as the entries are.
            let status = unsafe { NtQuerySystemInformation(SYSTEM_PROCESS_INFORMATION, table.as_mut_ptr().cast(), (table.len() * 8) as u32, &mut returned) };
            if status == STATUS_INFO_LENGTH_MISMATCH {
                // Processes and threads start meanwhile: leave room above what it asked for.
                bytes = bytes.max(returned as usize) + bytes / 4;
                continue;
            }
            if status < 0 {
                break;
            }
            let filled = match returned as usize {
                0 => table.len() * 8,
                n => n.min(table.len() * 8),
            };
            SIZE.store(filled + filled / 8, Ordering::Relaxed);
            return parse(&table, filled);
        }
        HashMap::new()
    }

    fn parse(table: &[u64], filled: usize) -> HashMap<u32, Entry> {
        let base = table.as_ptr().cast::<u8>();
        let mut found = HashMap::new();
        let mut offset = 0usize;
        while offset + size_of::<SystemProcess>() <= filled {
            // SAFETY: the whole entry lies inside the filled part of `table`, checked just above.
            let process = unsafe { base.add(offset).cast::<SystemProcess>().read_unaligned() };
            let (name_at, name_len) = (process.image_name.buffer as usize, process.image_name.length as usize);
            // The name is stored inside the table too; the idle process has none.
            let name = if name_at >= base as usize && name_at + name_len <= base as usize + filled && name_len % 2 == 0 {
                let units: Vec<u16> = (0..name_len / 2)
                    // SAFETY: the name's bytes lie inside the filled part of `table`, checked just above.
                    .map(|i| unsafe { (name_at as *const u16).add(i).read_unaligned() })
                    .collect();
                String::from_utf16_lossy(&units)
            } else {
                String::new()
            };
            found.insert(process.unique_process_id as u32, Entry {
                parent: process.inherited_from_unique_process_id as u32,
                name,
                created: process.create_time,
                ram_bytes: process.working_set_size as u64,
                cpu_ms: (process.user_time.max(0) as u64 + process.kernel_time.max(0) as u64) / 10_000,
            });
            if process.next_entry_offset == 0 {
                break;
            }
            offset += process.next_entry_offset as usize;
        }
        found
    }

    pub fn tree(roots: &[u32]) -> Vec<Proc> {
        if roots.is_empty() {
            return Vec::new();
        }
        let processes = processes();
        let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
        for (&pid, entry) in &processes {
            if pid != entry.parent {
                children.entry(entry.parent).or_default().push(pid);
            }
        }
        let ports = listeners();
        let mut found = Vec::new();
        for &root in roots {
            if !processes.contains_key(&root) {
                continue;
            }
            let mut seen = HashSet::from([root]);
            let mut queue = VecDeque::from([root]);
            while let Some(pid) = queue.pop_front() {
                let entry = &processes[&pid];
                found.push(Proc {
                    root,
                    pid,
                    parent: entry.parent,
                    name: entry.name.clone(),
                    ram_bytes: entry.ram_bytes,
                    cpu_ms: entry.cpu_ms,
                    ports: ports.get(&pid).map(|ports| ports.iter().copied().collect()).unwrap_or_default(),
                });
                let mut kids = children.get(&pid).cloned().unwrap_or_default();
                kids.sort_unstable();
                for kid in kids {
                    // Windows hands a finished process's pid to a new one, while the
                    // old one's children still name that pid as their parent. A "child"
                    // older than this process was started by the pid's previous owner.
                    if processes[&kid].created >= entry.created && seen.insert(kid) {
                        queue.push_back(kid);
                    }
                }
            }
        }
        found
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn tree(_roots: &[u32]) -> Vec<super::Proc> {
        Vec::new()
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[test]
    fn no_roots_and_unknown_roots_find_nothing() {
        assert_eq!(tree(&[]), Vec::new());
        // Pids are multiples of four on Windows: this one cannot be running.
        assert_eq!(tree(&[u32::MAX - 2]), Vec::new());
    }

    #[test]
    fn the_root_comes_first_with_its_memory_cpu_time_and_listening_ports() {
        let v4 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let v6 = std::net::TcpListener::bind("[::1]:0").ok();
        // Enough work to show as CPU time.
        let mut spin = 0u64;
        let until = std::time::Instant::now() + std::time::Duration::from_millis(60);
        while std::time::Instant::now() < until {
            spin = spin.wrapping_add(std::hint::black_box(1));
        }
        let me = std::process::id();
        let found = tree(&[me]);
        let own = &found[0];
        assert_eq!((own.root, own.pid), (me, me));
        assert!(own.name.to_lowercase().ends_with(".exe"), "{}", own.name);
        assert!(own.ram_bytes > 1 << 20, "{}", own.ram_bytes);
        assert!(own.cpu_ms >= 15, "{} ms after spinning {spin} times", own.cpu_ms);
        assert!(own.ports.contains(&v4.local_addr().unwrap().port()), "{:?}", own.ports);
        if let Some(v6) = v6 {
            assert!(own.ports.contains(&v6.local_addr().unwrap().port()), "{:?}", own.ports);
        }
        assert!(own.ports.windows(2).all(|pair| pair[0] < pair[1]), "{:?}", own.ports);
    }

    #[test]
    fn a_child_and_its_own_child_are_found_under_the_root() {
        // cmd (child) runs ping (grandchild) long enough to be seen.
        let mut child = Command::new("cmd")
            .args(["/c", "ping -n 6 127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let me = std::process::id();
        let mut found = Vec::new();
        for _ in 0..50 {
            found = tree(&[me]);
            if found.iter().any(|p| p.name.eq_ignore_ascii_case("PING.EXE")) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
        let cmd = found.iter().find(|p| p.pid == child.id()).expect("the child is listed");
        assert_eq!((cmd.root, cmd.parent), (me, me));
        assert!(cmd.name.eq_ignore_ascii_case("cmd.exe"), "{}", cmd.name);
        let ping = found.iter().find(|p| p.name.eq_ignore_ascii_case("PING.EXE")).expect("the grandchild is listed");
        assert_eq!((ping.root, ping.parent), (me, cmd.pid));
        // The root itself is first; nothing is listed twice under one root.
        assert_eq!(found[0].pid, me);
        let mut pids: Vec<u32> = found.iter().map(|p| p.pid).collect();
        pids.sort_unstable();
        pids.dedup();
        assert_eq!(pids.len(), found.len());
    }

    #[test]
    fn a_scan_is_cheap_enough_to_repeat() {
        let me = std::process::id();
        let started = std::time::Instant::now();
        for _ in 0..20 {
            tree(&[me]);
        }
        // Generous: a scan runs tens of milliseconds; shelling out for it would take seconds each.
        assert!(started.elapsed() < std::time::Duration::from_secs(4), "{:?} for 20 scans", started.elapsed());
    }
}
