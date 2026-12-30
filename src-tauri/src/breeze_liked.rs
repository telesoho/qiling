//! Keep a Breeze utterance the user liked, and register it as a saved Breeze voice.
//!
//! Only audio synthesized by the Breeze adapter is captured here. The latest
//! completed Breeze utterance stays in memory; "keep" writes it as wav + txt.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::voice;

/// Breeze reference clips shorter than this may be rejected or clone poorly.
pub const MIN_REFERENCE_SECS: f64 = 2.5;
const MAX_KEPT: usize = 50;

#[derive(Clone, Debug)]
pub struct CapturedClip {
    pub text: String,
    pub sample_rate: u32,
    pub pcm: Vec<u8>,
}

impl CapturedClip {
    pub fn seconds(&self) -> f64 {
        if self.sample_rate == 0 {
            return 0.0;
        }
        (self.pcm.len() / 2) as f64 / self.sample_rate as f64
    }
}

#[derive(Default)]
pub struct LatestClip {
    clip: Mutex<Option<CapturedClip>>,
}

impl LatestClip {
    pub fn remember(&self, clip: CapturedClip) {
        if clip.pcm.len() < 2 || clip.text.trim().is_empty() {
            return;
        }
        *self.clip.lock().unwrap_or_else(|err| err.into_inner()) = Some(clip);
    }

    pub fn snapshot(&self) -> Option<CapturedClip> {
        self.clip.lock().unwrap_or_else(|err| err.into_inner()).clone()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestView {
    pub available: bool,
    pub text: String,
    pub seconds: f64,
    pub too_short: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct KeptClip {
    pub id: String,
    pub text: String,
    pub seconds: f64,
    pub too_short: bool,
    pub saved_at_ms: u64,
    #[serde(default)]
    pub registered_as: Option<String>,
    #[serde(default)]
    pub wav_path: String,
    #[serde(default)]
    pub text_path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepResult {
    pub clip: KeptClip,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterResult {
    pub registered: bool,
    pub waiting_for_breeze: bool,
    pub voice_id: Option<String>,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LikedVoicesView {
    pub latest: LatestView,
    pub kept: Vec<KeptClip>,
    pub kept_dir: String,
    pub default_voice: Option<String>,
}

pub fn latest_view(latest: &LatestClip) -> LatestView {
    match latest.snapshot() {
        Some(clip) => {
            let seconds = clip.seconds();
            LatestView {
                available: true,
                text: clip.text,
                seconds,
                too_short: seconds < MIN_REFERENCE_SECS,
            }
        }
        None => LatestView {
            available: false,
            text: String::new(),
            seconds: 0.0,
            too_short: false,
        },
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Same folder the Breeze adapter uses for default.json and voices.
pub fn breeze_state_dir() -> PathBuf {
    if let Some(state) = env_path("QILING_BREEZE_STATE") {
        return state;
    }
    let base = env_path("QILING_APPDATA")
        .or_else(|| env_path("SIJU_APPDATA"))
        .or_else(|| env_path("APPDATA"))
        .unwrap_or_else(|| {
            let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into());
            PathBuf::from(home).join("AppData").join("Roaming")
        });
    base.join("com.qiling.pet").join("breeze")
}

pub fn kept_dir() -> PathBuf {
    breeze_state_dir().join("kept")
}

pub fn pcm_wav(sample_rate: u32, pcm: &[u8]) -> Vec<u8> {
    let pcm = &pcm[..pcm.len() - (pcm.len() % 2)];
    let data_len = pcm.len() as u32;
    let mut out = Vec::with_capacity(44 + pcm.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(pcm);
    out
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    id.len() <= 64 && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn fill_paths(dir: &Path, clip: &mut KeptClip) {
    clip.wav_path = dir.join(format!("{}.wav", clip.id)).display().to_string();
    clip.text_path = dir.join(format!("{}.txt", clip.id)).display().to_string();
}

pub fn keep_latest(latest: &LatestClip) -> Result<KeepResult, String> {
    keep_latest_in(latest, &kept_dir())
}

pub fn keep_latest_in(latest: &LatestClip, dir: &Path) -> Result<KeepResult, String> {
    let clip = latest
        .snapshot()
        .ok_or_else(|| "还没有可以保存的 Breeze 语音。先让器灵用本机 Breeze 说一句。".to_string())?;
    fs::create_dir_all(dir).map_err(|err| format!("无法创建保存目录：{err}"))?;
    let stamp = now_ms();
    let mut id = format!("liked-{stamp}");
    let mut bump = 0;
    while dir.join(format!("{id}.json")).exists() {
        bump += 1;
        id = format!("liked-{stamp}-{bump}");
    }
    let seconds = clip.seconds();
    let too_short = seconds < MIN_REFERENCE_SECS;
    fs::write(dir.join(format!("{id}.wav")), pcm_wav(clip.sample_rate, &clip.pcm))
        .map_err(|err| format!("无法写入音频：{err}"))?;
    fs::write(dir.join(format!("{id}.txt")), clip.text.as_bytes())
        .map_err(|err| format!("无法写入原文：{err}"))?;
    let mut kept = KeptClip {
        id,
        text: clip.text,
        seconds,
        too_short,
        saved_at_ms: stamp,
        registered_as: None,
        wav_path: String::new(),
        text_path: String::new(),
    };
    write_meta(dir, &kept)?;
    fill_paths(dir, &mut kept);
    let message = if too_short {
        format!(
            "已保存这段声音和原文，但只有 {seconds:.1} 秒，短于 Breeze 参考音建议的 {MIN_REFERENCE_SECS} 秒，可能注册不上或克隆效果不好。"
        )
    } else {
        format!("已保存这段声音和原文（{seconds:.1} 秒）。")
    };
    Ok(KeepResult { clip: kept, message })
}

fn write_meta(dir: &Path, clip: &KeptClip) -> Result<(), String> {
    let body = serde_json::to_string_pretty(clip).map_err(|err| err.to_string())?;
    fs::write(dir.join(format!("{}.json", clip.id)), body).map_err(|err| format!("无法写入记录：{err}"))
}

pub fn list_kept() -> Vec<KeptClip> {
    list_kept_in(&kept_dir())
}

pub fn list_kept_in(dir: &Path) -> Vec<KeptClip> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Ok(body) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut clip) = serde_json::from_str::<KeptClip>(&body) else {
            continue;
        };
        if !valid_id(&clip.id) || !dir.join(format!("{}.wav", clip.id)).is_file() {
            continue;
        }
        fill_paths(dir, &mut clip);
        out.push(clip);
    }
    out.sort_by(|a, b| b.saved_at_ms.cmp(&a.saved_at_ms));
    out.truncate(MAX_KEPT);
    out
}

fn load_kept(dir: &Path, id: &str) -> Result<(KeptClip, Vec<u8>, String), String> {
    if !valid_id(id) {
        return Err("保存的声音编号不对。".into());
    }
    let body = fs::read_to_string(dir.join(format!("{id}.json")))
        .map_err(|_| "找不到这段保存的声音。".to_string())?;
    let mut clip: KeptClip = serde_json::from_str(&body).map_err(|err| format!("记录损坏：{err}"))?;
    fill_paths(dir, &mut clip);
    let wav = fs::read(dir.join(format!("{id}.wav"))).map_err(|err| format!("无法读取音频：{err}"))?;
    let text = fs::read_to_string(dir.join(format!("{id}.txt"))).unwrap_or_else(|_| clip.text.clone());
    clip.text = text.trim().to_string();
    Ok((clip, wav, text.trim().to_string()))
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(1))
        .timeout_read(timeout)
        .timeout_write(Duration::from_secs(30))
        .build()
}

fn breeze_ready(url: &str) -> bool {
    match agent(Duration::from_secs(3)).get(&format!("{url}/health")).call() {
        Ok(resp) => resp
            .into_string()
            .map(|body| voice::health_ready_breeze(&body))
            .unwrap_or(false),
        Err(_) => false,
    }
}

pub fn current_default(url: &str) -> Option<String> {
    let resp = agent(Duration::from_secs(3)).get(&format!("{url}/v1/voices")).call().ok()?;
    let body = resp.into_string().ok()?;
    let data: serde_json::Value = serde_json::from_str(&body).ok()?;
    data.get("defaultVoice")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn multipart(fields: &[(&str, &str)], file: (&str, &str, &[u8])) -> (Vec<u8>, String) {
    let boundary = format!("----qilingLiked{}", now_ms());
    let mut body = Vec::new();
    for (name, value) in fields {
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }
    let (field, filename, bytes) = file;
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!("Content-Disposition: form-data; name=\"{field}\"; filename=\"{filename}\"\r\n")
            .as_bytes(),
    );
    body.extend_from_slice(b"Content-Type: audio/wav\r\n\r\n");
    body.extend_from_slice(bytes);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (body, format!("multipart/form-data; boundary={boundary}"))
}

fn error_detail(err: ureq::Error) -> String {
    match err {
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            let reason = serde_json::from_str::<serde_json::Value>(&body)
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(|s| s.to_string()))
                .unwrap_or(body);
            format!("HTTP {code} {reason}")
        }
        ureq::Error::Transport(err) => format!("Breeze 没有响应：{err}"),
    }
}

pub fn register_kept(url: &Result<String, String>, id: &str) -> Result<RegisterResult, String> {
    register_kept_in(url, &kept_dir(), id)
}

pub fn register_kept_in(
    url: &Result<String, String>,
    dir: &Path,
    id: &str,
) -> Result<RegisterResult, String> {
    let (mut clip, wav, text) = load_kept(dir, id)?;
    let waiting = |detail: String| RegisterResult {
        registered: false,
        waiting_for_breeze: true,
        voice_id: None,
        message: format!(
            "这段声音和原文已经保存在本机。{detail}等 Breeze 启动后，再点“注册并设为默认”。"
        ),
    };
    let url = match url {
        Ok(url) => url.clone(),
        Err(detail) => return Ok(waiting(format!("{detail}。"))),
    };
    if !breeze_ready(&url) {
        return Ok(waiting(format!("本机 Breeze 服务没开（{url}）。")));
    }
    let voice_id = clip
        .registered_as
        .clone()
        .filter(|value| valid_id(value))
        .unwrap_or_else(|| clip.id.clone());
    let already = clip.registered_as.is_some();
    if !already {
        let (body, content_type) = multipart(
            &[
                ("prompt_text", text.as_str()),
                ("voice_id", voice_id.as_str()),
                ("name", "喜欢的声音"),
            ],
            ("prompt_audio", &format!("{voice_id}.wav"), &wav),
        );
        let response = agent(Duration::from_secs(120))
            .post(&format!("{url}/v1/voices"))
            .set("Content-Type", &content_type)
            .send_bytes(&body);
        match response {
            Ok(_) => {}
            // 409: this clip was registered before but the record was lost. Reuse it.
            Err(ureq::Error::Status(409, _)) => {}
            Err(err) => {
                let detail = error_detail(err);
                let short = if clip.too_short {
                    format!("这段只有 {:.1} 秒，可能太短。", clip.seconds)
                } else {
                    String::new()
                };
                return Ok(RegisterResult {
                    registered: false,
                    waiting_for_breeze: false,
                    voice_id: None,
                    message: format!("注册没有成功（{detail}）。{short}音频和原文仍保存在本机。"),
                });
            }
        }
    }
    match agent(Duration::from_secs(10))
        .post(&format!("{url}/v1/voices/{voice_id}/default"))
        .call()
    {
        Ok(_) => {
            clip.registered_as = Some(voice_id.clone());
            let _ = write_meta(dir, &clip);
            Ok(RegisterResult {
                registered: true,
                waiting_for_breeze: false,
                voice_id: Some(voice_id.clone()),
                message: format!("已注册为 Breeze 音色 {voice_id}，并设为默认。之后本机 Breeze 会按这段声音来说话。"),
            })
        }
        Err(err) => Ok(RegisterResult {
            registered: false,
            waiting_for_breeze: false,
            voice_id: Some(voice_id),
            message: format!("音色已注册，但设为默认失败（{}）。", error_detail(err)),
        }),
    }
}

pub fn delete_kept(id: &str) -> Result<(), String> {
    if !valid_id(id) {
        return Err("保存的声音编号不对。".into());
    }
    let dir = kept_dir();
    for ext in ["wav", "txt", "json"] {
        let path = dir.join(format!("{id}.{ext}"));
        if path.exists() {
            fs::remove_file(&path).map_err(|err| format!("无法删除：{err}"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("qiling-liked-{tag}-{}", now_ms()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn wav_round_trips_through_voice_parser() {
        let pcm: Vec<u8> = (0..4800u32).flat_map(|i| ((i % 200) as i16).to_le_bytes()).collect();
        let wav = pcm_wav(24_000, &pcm);
        let (rate, data) = voice::wav_pcm(&wav).expect("wav");
        assert_eq!(rate, 24_000);
        assert_eq!(data, pcm);
    }

    #[test]
    fn keep_writes_wav_and_exact_text_and_flags_short_clip() {
        let dir = temp_dir("keep");
        let latest = LatestClip::default();
        assert!(keep_latest_in(&latest, &dir).is_err());
        latest.remember(CapturedClip {
            text: "你好，今天天气不错。".into(),
            sample_rate: 24_000,
            pcm: vec![0u8; 24_000], // 0.5 s
        });
        let kept = keep_latest_in(&latest, &dir).unwrap();
        assert!(kept.clip.too_short);
        assert!(kept.message.contains("短于"));
        let txt = fs::read_to_string(dir.join(format!("{}.txt", kept.clip.id))).unwrap();
        assert_eq!(txt, "你好，今天天气不错。");
        let wav = fs::read(dir.join(format!("{}.wav", kept.clip.id))).unwrap();
        assert_eq!(voice::wav_pcm(&wav).unwrap().1.len(), 24_000);
        let listed = list_kept_in(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].text, "你好，今天天气不错。");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn newer_breeze_utterance_replaces_latest_and_empty_is_ignored() {
        let latest = LatestClip::default();
        latest.remember(CapturedClip { text: "第一句".into(), sample_rate: 24_000, pcm: vec![1, 0] });
        latest.remember(CapturedClip { text: "".into(), sample_rate: 24_000, pcm: vec![1, 0] });
        latest.remember(CapturedClip { text: "第二句".into(), sample_rate: 24_000, pcm: vec![2, 0, 3, 0] });
        let snap = latest.snapshot().unwrap();
        assert_eq!(snap.text, "第二句");
        assert_eq!(snap.pcm.len(), 4);
    }

    #[test]
    fn register_without_breeze_keeps_files_and_reports_waiting() {
        let dir = temp_dir("wait");
        let latest = LatestClip::default();
        latest.remember(CapturedClip {
            text: "这句声音好听。".into(),
            sample_rate: 24_000,
            pcm: vec![0u8; 24_000 * 2 * 3],
        });
        let kept = keep_latest_in(&latest, &dir).unwrap();
        assert!(!kept.clip.too_short);
        let result = register_kept_in(&Err("地址无效".into()), &dir, &kept.clip.id).unwrap();
        assert!(!result.registered);
        assert!(result.waiting_for_breeze);
        assert!(dir.join(format!("{}.wav", kept.clip.id)).is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
