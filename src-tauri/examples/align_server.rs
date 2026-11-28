//! The app's `align_lyrics` command over stdin/stdout, for running the
//! TypeScript lyrics pipeline (loader.ts) outside the app on cached songs:
//! `cargo run --release --example align_server -- <stems dir>`
//! Each input line is `{"source", "lines", "windows", "lrc"}` as the command
//! takes them; each output line is the result (or `{"error": …}`). Emissions
//! come from `<stems>/<source>.mms`, as the app caches them.
use open_karaoke_lib::audio::align::{align_lines_guided, align_lines_within, Emissions, STAR_PENALTY};
use std::collections::HashMap;
use std::io::{BufRead, Write};

#[derive(serde::Deserialize)]
struct Request {
    source: String,
    lines: Vec<Vec<String>>,
    #[serde(default)]
    windows: Option<Vec<Option<(f64, f64)>>>,
    #[serde(default)]
    lrc: Option<Vec<Option<f64>>>,
}

fn main() {
    let stems = std::env::args().nth(1).expect("usage: align_server <stems dir>");
    let mut cache: HashMap<String, Emissions> = HashMap::new();
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let line = line.expect("stdin");
        let out = (|| -> Result<String, String> {
            let req: Request = serde_json::from_str(&line).map_err(|e| e.to_string())?;
            if !cache.contains_key(&req.source) {
                let bytes = std::fs::read(format!("{stems}/{}.mms", req.source)).map_err(|e| e.to_string())?;
                cache.insert(req.source.clone(), Emissions::from_bytes(&bytes).ok_or("bad emissions")?);
            }
            let em = &cache[&req.source];
            let windows = req.windows.unwrap_or_default();
            // As `align_lyrics` in lib.rs.
            let times = match req.lrc {
                Some(lrc) if windows.iter().all(Option::is_none) => align_lines_guided(em, &req.lines, &lrc, STAR_PENALTY),
                _ => align_lines_within(em, &req.lines, &windows, STAR_PENALTY),
            }?;
            serde_json::to_string(&times).map_err(|e| e.to_string())
        })()
        .unwrap_or_else(|e| serde_json::json!({ "error": e }).to_string());
        let mut o = stdout.lock();
        writeln!(o, "{out}").unwrap();
        o.flush().unwrap();
    }
}
