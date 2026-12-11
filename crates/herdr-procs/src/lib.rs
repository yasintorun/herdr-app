//! What runs under a process: its descendants, with each one's memory, CPU
//! time and the TCP ports it listens on. Herdr asks this for its terminals,
//! to show what each project runs (dev servers, renders, agents) and what it
//! costs, and to stop one of them.
//!
//! Read straight from the OS: one process table (which already carries each
//! process's parent, start time, memory and CPU time) and the TCP listener
//! tables. A scan starts no process, so it stays in the tens of milliseconds
//! on a loaded machine with 800 processes: cheap enough to repeat every few
//! seconds. Shelling out to PowerShell and WMI for the same answer took
//! seconds there, and a Toolhelp snapshot plus an OpenProcess per descendant
//! took 300 ms. What only the process itself can tell (its command line, its
//! working folder) is read once per process and remembered while it runs.
//!
//! Windows only so far; elsewhere a scan finds nothing.

/// One process found by a scan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proc {
    /// What it was reached from: one of the roots asked for, a process asked
    /// for by [`Ask::known`], or itself for one found by [`Ask::folders`].
    pub root: u32,
    pub pid: u32,
    pub parent: u32,
    /// Executable name, such as `node.exe`.
    pub name: String,
    /// When it started, in milliseconds since the Unix epoch. With the pid,
    /// this tells it from a later process Windows hands the same pid.
    pub started: u64,
    /// Working set in bytes.
    pub ram_bytes: u64,
    /// Kernel plus user CPU time since it started, in milliseconds.
    pub cpu_ms: u64,
    /// TCP ports it listens on, ascending, each once.
    pub ports: Vec<u16>,
    /// Its command line, from [`scan`] when the process lets it be read.
    pub command: Option<String>,
    /// For a process found by [`Ask::folders`] and everything under it: the
    /// index of the folder its working folder lies in.
    pub folder: Option<usize>,
}

/// What [`scan`] looks for.
#[derive(Debug, Default, Clone)]
pub struct Ask {
    /// Every process under each of these (the root itself first).
    pub roots: Vec<u32>,
    /// Processes found before, as (pid, started): each is found again, with
    /// what runs under it, for as long as it runs, even once nothing ties it
    /// to a root any more (its terminal closed, its parent exited).
    pub known: Vec<(u32, u64)>,
    /// Folders, such as projects' own. A process found by nothing else is
    /// found, with what runs under it, when it listens on a TCP port or is
    /// named in `names`, and its working folder lies in one of these (the
    /// longest that holds it).
    pub folders: Vec<String>,
    /// Executable names, without `.exe` and in any case, such as `ffmpeg`.
    pub names: Vec<String>,
}

/// What a [`scan`] found.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Scan {
    /// Logical processors, to turn CPU time into a share of the machine.
    pub cpus: u32,
    pub procs: Vec<Proc>,
}

/// Every process under each root: the root first, then its descendants
/// breadth-first. A root that is not running gives nothing. With one root
/// below another, the shared processes appear under both. No command lines.
///
/// A process whose parent has already exited is not found: nothing ties it
/// to the root any more.
pub fn tree(roots: &[u32]) -> Vec<Proc> {
    imp::tree(roots)
}

/// Everything `ask` asks for, each process once, with command lines.
pub fn scan(ask: &Ask) -> Scan {
    Scan { cpus: std::thread::available_parallelism().map_or(1, |n| n.get() as u32), procs: imp::scan(ask) }
}

/// Ends a process and everything running under it: the process first, so
/// what started the rest cannot start them again, then its descendants.
/// `started` must still match: a pid Windows has handed to another process
/// since is left alone. Gives how many ended.
pub fn stop(pid: u32, started: u64) -> Result<usize, String> {
    if pid == 0 || pid == 4 || pid == std::process::id() {
        return Err(format!("process {pid} is not one to stop"));
    }
    imp::stop(pid, started)
}

/// A path as compared with another: `\` separators, no trailing one, lower case.
fn plain(path: &str) -> String {
    let path = path.replace('/', "\\").to_lowercase();
    let trimmed = path.trim_end_matches('\\');
    // A drive's root keeps its separator: "c:" alone is that drive's current folder.
    if trimmed.len() == 2 && trimmed.ends_with(':') { format!("{trimmed}\\") } else { trimmed.to_owned() }
}

/// The index of the longest of `folders` that `path` lies in (or is).
fn folder_of(folders: &[String], path: &str) -> Option<usize> {
    let path = plain(path);
    folders
        .iter()
        .enumerate()
        .map(|(i, folder)| (i, plain(folder)))
        .filter(|(_, folder)| {
            !folder.is_empty()
                && (path == *folder || path.strip_prefix(folder.as_str()).is_some_and(|rest| folder.ends_with('\\') || rest.starts_with('\\')))
        })
        .max_by_key(|(_, folder)| folder.len())
        .map(|(i, _)| i)
}

/// `node.exe` -> `node`.
fn stem(name: &str) -> String {
    let lower = name.to_lowercase();
    lower.strip_suffix(".exe").map(str::to_owned).unwrap_or(lower)
}

#[cfg(windows)]
mod imp {
    use super::{folder_of, stem, Ask, Proc};
    use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{LazyLock, Mutex};
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_LISTENER};
    use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE, PROCESS_VM_READ};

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
    // one's times and memory) measured ten times slower. The same library
    // answers what a single process holds: its command line, its PEB.
    #[link(name = "ntdll", kind = "raw-dylib")]
    unsafe extern "system" {
        fn NtQuerySystemInformation(class: u32, information: *mut c_void, length: u32, returned: *mut u32) -> i32;
        fn NtQueryInformationProcess(process: HANDLE, class: u32, information: *mut c_void, length: u32, returned: *mut u32) -> i32;
    }
    const SYSTEM_PROCESS_INFORMATION: u32 = 5;
    const PROCESS_BASIC_INFORMATION: u32 = 0;
    const PROCESS_WOW64_INFORMATION: u32 = 26;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
    const STATUS_BUFFER_OVERFLOW: i32 = 0x8000_0005_u32 as i32;
    const STATUS_BUFFER_TOO_SMALL: i32 = 0xC000_0023_u32 as i32;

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

    /// A process's start (FILETIME ticks since 1601) in milliseconds since 1970.
    fn started_ms(created: i64) -> u64 {
        (created.max(0) as u64 / 10_000).saturating_sub(11_644_473_600_000)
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

    /// The process table with each process's children.
    struct Table {
        processes: HashMap<u32, Entry>,
        children: HashMap<u32, Vec<u32>>,
    }

    impl Table {
        fn read() -> Self {
            let processes = processes();
            let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
            for (&pid, entry) in &processes {
                if pid != entry.parent {
                    children.entry(entry.parent).or_default().push(pid);
                }
            }
            for kids in children.values_mut() {
                kids.sort_unstable();
            }
            Table { processes, children }
        }

        /// `root`, then everything under it breadth-first; nothing when it isn't running.
        fn under(&self, root: u32) -> Vec<u32> {
            if !self.processes.contains_key(&root) {
                return Vec::new();
            }
            let mut seen = HashSet::from([root]);
            let mut queue = VecDeque::from([root]);
            let mut found = Vec::new();
            while let Some(pid) = queue.pop_front() {
                found.push(pid);
                let created = self.processes[&pid].created;
                for &kid in self.children.get(&pid).map(Vec::as_slice).unwrap_or_default() {
                    // Windows hands a finished process's pid to a new one, while the
                    // old one's children still name that pid as their parent. A "child"
                    // older than this process was started by the pid's previous owner.
                    if self.processes[&kid].created >= created && seen.insert(kid) {
                        queue.push_back(kid);
                    }
                }
            }
            found
        }

        fn proc(&self, root: u32, pid: u32, ports: &HashMap<u32, BTreeSet<u16>>, folder: Option<usize>) -> Proc {
            let entry = &self.processes[&pid];
            Proc {
                root,
                pid,
                parent: entry.parent,
                name: entry.name.clone(),
                started: started_ms(entry.created),
                ram_bytes: entry.ram_bytes,
                cpu_ms: entry.cpu_ms,
                ports: ports.get(&pid).map(|ports| ports.iter().copied().collect()).unwrap_or_default(),
                command: None,
                folder,
            }
        }
    }

    pub fn tree(roots: &[u32]) -> Vec<Proc> {
        if roots.is_empty() {
            return Vec::new();
        }
        let table = Table::read();
        let ports = listeners();
        roots.iter().flat_map(|&root| table.under(root).into_iter().map(move |pid| (root, pid)))
            .map(|(root, pid)| table.proc(root, pid, &ports, None))
            .collect()
    }

    pub fn scan(ask: &Ask) -> Vec<Proc> {
        let table = Table::read();
        let ports = listeners();
        let mut seen = HashSet::new();
        let mut found = Vec::new();
        let add = |root: u32, folder: Option<usize>, seen: &mut HashSet<u32>, found: &mut Vec<Proc>| {
            for pid in table.under(root) {
                if seen.insert(pid) {
                    found.push(table.proc(root, pid, &ports, folder));
                }
            }
        };
        for &root in &ask.roots {
            add(root, None, &mut seen, &mut found);
        }
        for &(pid, started) in &ask.known {
            if !seen.contains(&pid) && table.processes.get(&pid).is_some_and(|e| started_ms(e.created) == started) {
                add(pid, None, &mut seen, &mut found);
            }
        }
        if !ask.folders.is_empty() {
            let names: HashSet<String> = ask.names.iter().map(|n| stem(n)).collect();
            // Oldest first: a process comes before anything it started, which then
            // shows under it rather than as one of its own.
            let mut loose: Vec<(i64, u32)> = table.processes.iter()
                .filter(|(pid, entry)| !seen.contains(*pid) && (ports.contains_key(*pid) || names.contains(&stem(&entry.name))))
                .map(|(&pid, entry)| (entry.created, pid))
                .collect();
            loose.sort_unstable();
            for (created, pid) in loose {
                if seen.contains(&pid) {
                    continue;
                }
                let folder = details(pid, created, |d| d.cwd(pid)).and_then(|cwd| folder_of(&ask.folders, &cwd));
                if folder.is_some() {
                    add(pid, folder, &mut seen, &mut found);
                }
            }
        }
        for p in &mut found {
            let created = table.processes[&p.pid].created;
            p.command = details(p.pid, created, |d| d.command(p.pid));
        }
        forget_ended(&table);
        found
    }

    pub fn stop(pid: u32, started: u64) -> Result<usize, String> {
        let table = Table::read();
        if !table.processes.get(&pid).is_some_and(|e| started_ms(e.created) == started) {
            return Err("it has already ended".into());
        }
        let mut stopped = 0;
        for (i, kid) in table.under(pid).into_iter().enumerate() {
            match terminate(kid) {
                Ok(()) => stopped += 1,
                // What runs under it may end on its own meanwhile; the process itself must go.
                Err(e) if i == 0 => return Err(e),
                Err(_) => {}
            }
        }
        Ok(stopped)
    }

    /// A process handle, closed when dropped.
    struct Handle(HANDLE);

    impl Drop for Handle {
        fn drop(&mut self) {
            // SAFETY: the handle came from OpenProcess and is closed once.
            unsafe { CloseHandle(self.0) };
        }
    }

    fn open(pid: u32, access: u32) -> Option<Handle> {
        // SAFETY: plain call; a null handle means it failed.
        let handle = unsafe { OpenProcess(access, 0, pid) };
        (!handle.is_null()).then_some(Handle(handle))
    }

    fn terminate(pid: u32) -> Result<(), String> {
        let handle = open(pid, PROCESS_TERMINATE).ok_or_else(|| std::io::Error::last_os_error().to_string())?;
        // SAFETY: a live handle with PROCESS_TERMINATE.
        if unsafe { TerminateProcess(handle.0, 1) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        Ok(())
    }

    /// What has been read from one process, kept while it runs: neither its
    /// command line nor its working folder is read again (a shell's working
    /// folder changes, but a server's or a render's stays where it started).
    #[derive(Default)]
    struct Details {
        command: Option<Option<String>>,
        cwd: Option<Option<String>>,
    }

    impl Details {
        fn command(&mut self, pid: u32) -> Option<String> {
            self.command.get_or_insert_with(|| command_line(pid)).clone()
        }

        fn cwd(&mut self, pid: u32) -> Option<String> {
            self.cwd.get_or_insert_with(|| working_folder(pid)).clone()
        }
    }

    /// (pid, created) -> what was read from that process.
    static DETAILS: LazyLock<Mutex<HashMap<(u32, i64), Details>>> = LazyLock::new(Default::default);

    fn details<T>(pid: u32, created: i64, read: impl FnOnce(&mut Details) -> T) -> T {
        let mut all = DETAILS.lock().unwrap_or_else(|e| e.into_inner());
        read(all.entry((pid, created)).or_default())
    }

    fn forget_ended(table: &Table) {
        let mut all = DETAILS.lock().unwrap_or_else(|e| e.into_inner());
        all.retain(|(pid, created), _| table.processes.get(pid).is_some_and(|e| e.created == *created));
    }

    /// A UNICODE_STRING in `buffer` whose characters also lie in `buffer`.
    fn string_in(buffer: &[u64]) -> Option<String> {
        if buffer.len() * 8 < size_of::<UnicodeString>() {
            return None;
        }
        // SAFETY: `buffer` starts with a UNICODE_STRING (checked to fit) and is 8-aligned.
        let s = unsafe { buffer.as_ptr().cast::<UnicodeString>().read() };
        let (start, end) = (buffer.as_ptr() as usize, buffer.as_ptr() as usize + buffer.len() * 8);
        let (at, len) = (s.buffer as usize, s.length as usize);
        if len == 0 || len % 2 != 0 || at < start || at + len > end {
            return None;
        }
        // SAFETY: the characters lie inside `buffer`, checked just above.
        let units = unsafe { std::slice::from_raw_parts(s.buffer, len / 2) };
        Some(String::from_utf16_lossy(units))
    }

    /// The command line Windows keeps for the process (Windows 8.1 and later).
    fn command_line(pid: u32) -> Option<String> {
        let handle = open(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
        let mut size = 4096u32;
        for _ in 0..3 {
            let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
            let mut returned = 0u32;
            // SAFETY: `buffer` is writable for the length passed.
            let status = unsafe { NtQueryInformationProcess(handle.0, PROCESS_COMMAND_LINE_INFORMATION, buffer.as_mut_ptr().cast(), (buffer.len() * 8) as u32, &mut returned) };
            if matches!(status, STATUS_INFO_LENGTH_MISMATCH | STATUS_BUFFER_OVERFLOW | STATUS_BUFFER_TOO_SMALL) && returned as usize > buffer.len() * 8 {
                size = returned;
                continue;
            }
            return if status < 0 { None } else { string_in(&buffer) };
        }
        None
    }

    fn read<T: Copy>(handle: &Handle, at: usize) -> Option<T> {
        let mut value = std::mem::MaybeUninit::<T>::uninit();
        let mut done = 0usize;
        // SAFETY: `value` is writable for size_of::<T>() bytes; the other process's memory is only read.
        let ok = unsafe { ReadProcessMemory(handle.0, at as *const c_void, value.as_mut_ptr().cast(), size_of::<T>(), &mut done) };
        // SAFETY: the read filled every byte of `value`.
        (ok != 0 && done == size_of::<T>()).then(|| unsafe { value.assume_init() })
    }

    /// The process's current folder, from its PEB: `ProcessParameters` at 0x20,
    /// and in there `CurrentDirectory.DosPath` at 0x38 (64-bit layouts; a
    /// 32-bit process keeps others and gives nothing).
    #[cfg(target_pointer_width = "64")]
    fn working_folder(pid: u32) -> Option<String> {
        let handle = open(pid, PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ)?;
        let mut wow64 = 0usize;
        // SAFETY: `wow64` is writable for the length passed.
        let status = unsafe { NtQueryInformationProcess(handle.0, PROCESS_WOW64_INFORMATION, (&raw mut wow64).cast(), size_of::<usize>() as u32, std::ptr::null_mut()) };
        if status < 0 || wow64 != 0 {
            return None;
        }
        // PROCESS_BASIC_INFORMATION: exit status, PEB address, affinity, priority, pid, parent pid.
        let mut basic = [0usize; 6];
        // SAFETY: `basic` is writable for the length passed.
        let status = unsafe { NtQueryInformationProcess(handle.0, PROCESS_BASIC_INFORMATION, basic.as_mut_ptr().cast(), size_of_val(&basic) as u32, std::ptr::null_mut()) };
        if status < 0 || basic[1] == 0 {
            return None;
        }
        let parameters: usize = read(&handle, basic[1] + 0x20)?;
        let (length, buffer): (u16, usize) = (read(&handle, parameters + 0x38)?, read(&handle, parameters + 0x40)?);
        if length == 0 || length % 2 != 0 || buffer == 0 {
            return None;
        }
        let mut units = vec![0u16; length as usize / 2];
        let mut done = 0usize;
        // SAFETY: `units` is writable for `length` bytes; the other process's memory is only read.
        let ok = unsafe { ReadProcessMemory(handle.0, buffer as *const c_void, units.as_mut_ptr().cast(), length as usize, &mut done) };
        (ok != 0 && done == length as usize).then(|| String::from_utf16_lossy(&units))
    }

    #[cfg(not(target_pointer_width = "64"))]
    fn working_folder(_pid: u32) -> Option<String> {
        None
    }
}

#[cfg(not(windows))]
mod imp {
    use super::{Ask, Proc};

    pub fn tree(_roots: &[u32]) -> Vec<Proc> {
        Vec::new()
    }

    pub fn scan(_ask: &Ask) -> Vec<Proc> {
        Vec::new()
    }

    pub fn stop(_pid: u32, _started: u64) -> Result<usize, String> {
        Err("stopping a process is only supported on Windows so far".into())
    }
}

#[cfg(test)]
mod path_tests {
    use super::*;

    #[test]
    fn a_path_belongs_to_the_longest_folder_that_holds_it() {
        let folders = vec![r"C:\Github\me".to_owned(), r"c:/github/me/apps/anykitap/".to_owned(), r"C:\Github\melon".to_owned()];
        assert_eq!(folder_of(&folders, r"C:\Github\me\apps\anykitap\apps\web"), Some(1));
        assert_eq!(folder_of(&folders, r"C:\GITHUB\ME\APPS\ANYKITAP"), Some(1));
        assert_eq!(folder_of(&folders, r"C:\Github\me\other"), Some(0));
        // A folder whose name only starts the same holds nothing of the other.
        assert_eq!(folder_of(&folders, r"C:\Github\melonade"), None);
        assert_eq!(folder_of(&folders, r"D:\elsewhere"), None);
        assert_eq!(folder_of(&[r"C:\".to_owned()], r"C:\anything"), Some(0));
        assert_eq!(folder_of(&[String::new()], r"C:\anything"), None);
    }

    #[test]
    fn names_compare_without_exe_and_case() {
        assert_eq!(stem("FFmpeg.EXE"), "ffmpeg");
        assert_eq!(stem("node"), "node");
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    fn quiet(command: &mut Command) -> Child {
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
    }

    /// Scans until `found` says yes, for up to 5 s.
    fn scan_until(ask: &Ask, found: impl Fn(&Scan) -> bool) -> Scan {
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            let result = scan(ask);
            if found(&result) || Instant::now() > until {
                return result;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn now_ms() -> u64 {
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
    }

    #[test]
    fn no_roots_and_unknown_roots_find_nothing() {
        assert_eq!(tree(&[]), Vec::new());
        // Pids are multiples of four on Windows: this one cannot be running.
        assert_eq!(tree(&[u32::MAX - 2]), Vec::new());
        assert_eq!(scan(&Ask { known: vec![(u32::MAX - 2, 1)], ..Ask::default() }).procs, Vec::new());
    }

    #[test]
    fn the_root_comes_first_with_its_memory_cpu_time_and_listening_ports() {
        let v4 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let v6 = std::net::TcpListener::bind("[::1]:0").ok();
        // Enough work to show as CPU time.
        let mut spin = 0u64;
        let until = Instant::now() + Duration::from_millis(60);
        while Instant::now() < until {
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
        // Started before now, and not before this test run began.
        assert!(own.started <= now_ms() && own.started > now_ms() - 3_600_000, "{}", own.started);
        assert_eq!(own.command, None, "tree() reads no command lines");
    }

    #[test]
    fn a_child_and_its_own_child_are_found_under_the_root() {
        // cmd (child) runs ping (grandchild) long enough to be seen.
        let mut child = quiet(Command::new("cmd").args(["/c", "ping -n 6 127.0.0.1"]));
        let me = std::process::id();
        let mut found = Vec::new();
        for _ in 0..50 {
            found = tree(&[me]);
            // Other tests run pings too: this one's is the one under this child.
            if found.iter().any(|p| p.parent == child.id() && p.name.eq_ignore_ascii_case("PING.EXE")) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
        let cmd = found.iter().find(|p| p.pid == child.id()).expect("the child is listed");
        assert_eq!((cmd.root, cmd.parent), (me, me));
        assert!(cmd.name.eq_ignore_ascii_case("cmd.exe"), "{}", cmd.name);
        let ping = found.iter().find(|p| p.parent == cmd.pid && p.name.eq_ignore_ascii_case("PING.EXE")).expect("the grandchild is listed");
        assert_eq!(ping.root, me);
        // The root itself is first; nothing is listed twice under one root.
        assert_eq!(found[0].pid, me);
        let mut pids: Vec<u32> = found.iter().map(|p| p.pid).collect();
        pids.sort_unstable();
        pids.dedup();
        assert_eq!(pids.len(), found.len());
    }

    #[test]
    fn a_scan_reads_command_lines_and_finds_a_known_process_again() {
        let mut child = quiet(Command::new("cmd").args(["/c", "ping -n 8 127.0.0.1"]));
        let me = std::process::id();
        let ask = Ask { roots: vec![me], ..Ask::default() };
        let found = scan_until(&ask, |s| s.procs.iter().any(|p| p.parent == child.id() && p.name.eq_ignore_ascii_case("PING.EXE")));
        assert!(found.cpus >= 1);
        let cmd = found.procs.iter().find(|p| p.pid == child.id()).expect("the child is listed").clone();
        assert!(cmd.command.as_deref().is_some_and(|c| c.contains("ping -n 8")), "{:?}", cmd.command);
        let ping = found.procs.iter().find(|p| p.parent == cmd.pid && p.name.eq_ignore_ascii_case("PING.EXE")).expect("the grandchild is listed");
        assert!(ping.command.as_deref().is_some_and(|c| c.to_lowercase().contains("ping")), "{:?}", ping.command);

        // Asked for by pid and start: found with what runs under it, as its own root.
        let again = scan(&Ask { known: vec![(cmd.pid, cmd.started)], ..Ask::default() });
        assert_eq!(again.procs.first().map(|p| (p.root, p.pid)), Some((cmd.pid, cmd.pid)));
        assert!(again.procs.iter().any(|p| p.name.eq_ignore_ascii_case("PING.EXE") && p.root == cmd.pid));
        // Another start time is another process: nothing.
        assert_eq!(scan(&Ask { known: vec![(cmd.pid, cmd.started + 1)], ..Ask::default() }).procs, Vec::new());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_named_process_outside_the_roots_is_found_by_its_working_folder() {
        let folder = std::env::temp_dir().join(format!("herdr-procs-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let mut child = quiet(Command::new("ping").args(["-n", "8", "127.0.0.1"]).current_dir(&folder));
        let elsewhere = std::env::temp_dir().join("herdr-procs-elsewhere");
        let ask = Ask {
            folders: vec![elsewhere.to_string_lossy().into_owned(), folder.to_string_lossy().into_owned()],
            names: vec!["PING".into()],
            ..Ask::default()
        };
        let found = scan_until(&ask, |s| s.procs.iter().any(|p| p.pid == child.id()));
        let ping = found.procs.iter().find(|p| p.pid == child.id()).expect("the ping in that folder is found");
        assert_eq!((ping.root, ping.folder), (child.id(), Some(1)));
        // Not named, not listening: not found by its folder.
        let unnamed = scan(&Ask { names: vec![], ..ask.clone() });
        assert!(!unnamed.procs.iter().any(|p| p.pid == child.id()));
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&folder);
    }

    #[test]
    fn stopping_ends_the_process_and_what_runs_under_it_but_not_a_stranger() {
        let mut child = quiet(Command::new("cmd").args(["/c", "ping -n 30 127.0.0.1"]));
        let me = std::process::id();
        let found = scan_until(&Ask { roots: vec![me], ..Ask::default() }, |s| s.procs.iter().any(|p| p.parent == child.id() && p.name.eq_ignore_ascii_case("PING.EXE")));
        let cmd = found.procs.iter().find(|p| p.pid == child.id()).expect("the child is listed").clone();
        let ping = found.procs.iter().find(|p| p.parent == cmd.pid && p.name.eq_ignore_ascii_case("PING.EXE")).expect("the grandchild is listed").clone();

        assert!(stop(cmd.pid, cmd.started + 1).is_err(), "another start time is another process");
        assert!(stop(me, 0).is_err(), "never itself");
        let stopped = stop(cmd.pid, cmd.started);
        assert!(matches!(stopped, Ok(n) if n >= 2), "{stopped:?}");
        let ended = Instant::now() + Duration::from_secs(5);
        while child.try_wait().unwrap().is_none() && Instant::now() < ended {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(child.try_wait().unwrap().is_some(), "the child ended");
        let after = scan(&Ask { known: vec![(ping.pid, ping.started)], ..Ask::default() });
        assert_eq!(after.procs, Vec::new(), "the grandchild ended too");
        assert!(stop(cmd.pid, cmd.started).is_err(), "nothing left to stop");
    }

    #[test]
    fn a_scan_is_cheap_enough_to_repeat() {
        let me = std::process::id();
        let started = Instant::now();
        for _ in 0..20 {
            scan(&Ask { roots: vec![me], folders: vec![r"C:\nowhere-at-all".into()], names: vec!["ffmpeg".into()], ..Ask::default() });
        }
        // Generous: a scan runs tens of milliseconds; shelling out for it would take seconds each.
        assert!(started.elapsed() < Duration::from_secs(4), "{:?} for 20 scans", started.elapsed());
    }
}
