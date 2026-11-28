//! Prepares a song as the app caches it, for the lyrics bench
//! (`align_server`): separate the vocal, then the aligner's emissions and the
//! melody, with the app's models and the same steps as lib.rs.
//! `cargo run --release --example prepare_song -- <models dir> song.m4a <out dir> <id>`
//! Writes `<id>.vocals.wav`, `<id>.mms` and `<id>.melody.json` into the out dir.
use open_karaoke_lib::audio::align::Aligner;
use open_karaoke_lib::audio::analysis::mono;
use open_karaoke_lib::audio::decode::{decode_file, write_wav};
use open_karaoke_lib::audio::melody::{notes, Tracker, NOTE_HOLD_MS};
use open_karaoke_lib::audio::separate::{Separator, MODEL, MODEL_RATE};
use std::path::Path;
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [models, song, out, id] = &args[..] else {
        eprintln!("usage: prepare_song <models dir> song.m4a <out dir> <id>");
        std::process::exit(2);
    };
    let (models, out) = (Path::new(models), Path::new(out));
    let vox_wav = out.join(format!("{id}.vocals.wav"));
    let t0 = Instant::now();
    if !vox_wav.is_file() {
        // As `Separation::separate`: the vocal is the mix less the instrumental.
        let mix = decode_file(Path::new(song), MODEL_RATE).expect("decode");
        let mut sep = Separator::load(&models.join(MODEL.file), MODEL.config).expect("separation model");
        let mut vox = Vec::with_capacity(mix.len());
        sep.run(&mix, |seg, _| {
            let base = vox.len();
            vox.extend(seg.iter().enumerate().map(|(i, &v)| mix[base + i] - v));
            true
        })
        .expect("separate");
        write_wav(&vox_wav, &vox, MODEL_RATE).expect("write vocal");
        eprintln!("separated in {:.0} s", t0.elapsed().as_secs_f64());
    }
    // As `Vocal::Stem(path).mono_16k()`.
    let mono16 = mono(&decode_file(&vox_wav, 16_000).expect("decode vocal"));
    let mms = out.join(format!("{id}.mms"));
    if !mms.is_file() {
        let model = models.join(open_karaoke_lib::audio::align::MODEL.file);
        let em = Aligner::load(&model).expect("aligner").emissions(&mono16, |_| {}, || false).expect("emissions");
        std::fs::write(&mms, em.to_bytes()).expect("write emissions");
        eprintln!("emissions at {:.0} s", t0.elapsed().as_secs_f64());
    }
    let melody = out.join(format!("{id}.melody.json"));
    if !melody.is_file() {
        let model = models.join(open_karaoke_lib::audio::melody::MODEL.file);
        let contour = Tracker::load(&model).expect("melody model").contour(&mono16).expect("contour");
        std::fs::write(&melody, serde_json::to_vec(&notes(&contour, NOTE_HOLD_MS)).unwrap()).expect("write melody");
    }
    eprintln!("done in {:.0} s", t0.elapsed().as_secs_f64());
}
