//! Prints what `tree` finds under the given pids, and how long a scan takes:
//! `cargo run --release -p herdr-procs --example scan -- 1234 5678`

fn main() {
    let roots: Vec<u32> = std::env::args().skip(1).filter_map(|arg| arg.parse().ok()).collect();
    let found = herdr_procs::tree(&roots);
    for p in &found {
        println!("{:>7} <- {:>7} (root {:>7}) {:>8.1} MB {:>8} ms cpu  {:<22} {:?}", p.pid, p.parent, p.root, p.ram_bytes as f64 / 1048576.0, p.cpu_ms, p.name, p.ports);
    }
    let started = std::time::Instant::now();
    const RUNS: u32 = 20;
    for _ in 0..RUNS {
        herdr_procs::tree(&roots);
    }
    println!("{} processes under {} roots; {:.1} ms a scan", found.len(), roots.len(), started.elapsed().as_secs_f64() * 1000.0 / f64::from(RUNS));
}
