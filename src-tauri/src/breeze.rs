use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use base64::Engine;
use tauri::ipc::Channel;

use crate::breeze_liked::{CapturedClip, LatestClip};
use crate::cosyvoice::VoiceChunk;
use crate::voice;

const HEALTH_TIMEOUT: Duration = Duration::from_secs(2);
const SYNTH_TIMEOUT: Duration = Duration::from_secs(180);

/// HTTP client for the Breeze adapter the user started. This does not spawn Python or breeze-server.
pub struct VoiceHost {
    endpoint: Result<String, String>,
    generation: AtomicU64,
    /// Last completed Breeze utterance, so the user can keep a voice they liked.
    latest: LatestClip,
}

impl VoiceHost {
    pub fn new() -> Self {
        Self {
            endpoint: voice::configured_breeze_url(),
            generation: AtomicU64::new(1),
            latest: LatestClip::default(),
        }
    }

    pub fn status(&self) -> voice::VoiceReport {
        let url = match &self.endpoint {
            Ok(url) => url.clone(),
            Err(detail) => return voice::offline_report(detail.clone()),
        };
        match agent(HEALTH_TIMEOUT)
            .get(&format!("{url}/health"))
            .call()
        {
            Ok(resp) => match resp.into_string() {
                Ok(body) if voice::health_ready_breeze(&body) => {
                    voice::ready_report(voice::BREEZE_READY_DETAIL)
                }
                _ => voice::offline_report(
                    "本机这个端口有响应，但不是器灵的 Breeze-TTS-2 语音服务。",
                ),
            },
            Err(_) => voice::offline_report(format!(
                "本机 Breeze 服务没开（{url}）。先运行 python scripts/start_breeze.py，器灵改用系统语音。"
            )),
        }
    }

    pub fn endpoint(&self) -> Result<String, String> {
        self.endpoint.clone()
    }

    pub fn latest(&self) -> &LatestClip {
        &self.latest
    }

    fn remember(&self, text: &str, sample_rate: u32, pcm: Vec<u8>) {
        self.latest.remember(CapturedClip {
            text: text.to_string(),
            sample_rate,
            pcm,
        });
    }

    pub fn cancel(&self) {
        let next = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let Ok(url) = &self.endpoint else {
            return;
        };
        let _ = agent(Duration::from_secs(2))
            .post(&format!("{url}/v1/audio/cancel"))
            .send_json(voice::cancel_body(next));
    }

    pub fn shutdown(&self) {
        self.cancel();
    }

    pub fn synthesize(&self, text: &str, on_chunk: Channel<VoiceChunk>) -> Result<u32, String> {
        let mut captured = CapturedAudio::default();
        let result = self.synthesize_capturing(text, on_chunk, &mut captured);
        // Only a synthesis that ran to the end is a faithful copy of `text`.
        if result.is_ok() && captured.complete {
            self.remember(text.trim(), captured.sample_rate, captured.pcm);
        }
        result
    }

    fn synthesize_capturing(
        &self,
        text: &str,
        on_chunk: Channel<VoiceChunk>,
        captured: &mut CapturedAudio,
    ) -> Result<u32, String> {
        let line = text.trim();
        if line.is_empty() {
            return Err("failed:empty".into());
        }
        if line.chars().count() > 400 {
            return Err("failed:too_long".into());
        }
        let url = self
            .endpoint
            .as_ref()
            .map_err(|detail| format!("unavailable:{detail}"))?;
        let epoch = self.generation.load(Ordering::SeqCst);
        let response = agent(SYNTH_TIMEOUT)
            .post(&format!("{url}/v1/audio/speech"))
            .send_json(voice::speech_body(line, epoch));
        if self.generation.load(Ordering::SeqCst) != epoch {
            return Err("cancelled".into());
        }
        match response {
            Ok(resp) => self.read_audio(resp, epoch, &on_chunk, captured),
            Err(ureq::Error::Status(409, _)) => Err("cancelled".into()),
            Err(ureq::Error::Status(code, resp)) => {
                let body = resp.into_string().unwrap_or_default();
                Err(format!("failed:Breeze HTTP {code} {body}"))
            }
            Err(ureq::Error::Transport(err)) => {
                Err(format!("unavailable:Breeze 服务没有响应 {err}"))
            }
        }
    }

    fn read_audio(
        &self,
        resp: ureq::Response,
        epoch: u64,
        on_chunk: &Channel<VoiceChunk>,
        captured: &mut CapturedAudio,
    ) -> Result<u32, String> {
        let content_type = resp
            .header("Content-Type")
            .unwrap_or("")
            .to_ascii_lowercase();
        if content_type.contains("audio/wav") {
            return self.emit_wav(resp, epoch, on_chunk, captured);
        }
        let sample_rate = resp
            .header("X-Sample-Rate")
            .and_then(|value| value.parse().ok())
            .unwrap_or(24_000);
        let mut reader = resp.into_reader().take(32 * 1024 * 1024);
        let mut parser = voice::FrameParser::default();
        let mut buf = [0u8; 16 * 1024];
        let mut sent = 0u32;
        loop {
            if self.generation.load(Ordering::SeqCst) != epoch {
                return if sent > 0 {
                    Ok(sent)
                } else {
                    Err("cancelled".into())
                };
            }
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if let Err(err) =
                        self.emit_frames(parser.push(&buf[..n]), sample_rate, on_chunk, &mut sent, captured)
                    {
                        return if sent > 0 { Ok(sent) } else { Err(err) };
                    }
                }
                Err(err) => {
                    return if sent > 0 {
                        Ok(sent)
                    } else {
                        Err(format!("unavailable:Breeze 服务没有响应 {err}"))
                    };
                }
            }
        }
        if let Some(frame) = parser.finish() {
            if let Err(err) = self.emit_frames(vec![frame], sample_rate, on_chunk, &mut sent, captured) {
                return if sent > 0 { Ok(sent) } else { Err(err) };
            }
        }
        if self.generation.load(Ordering::SeqCst) != epoch {
            return if sent > 0 {
                Ok(sent)
            } else {
                Err("cancelled".into())
            };
        }
        if sent > 0 {
            captured.complete = !captured.failed;
            Ok(sent)
        } else {
            Err("failed:Breeze 没有返回音频".into())
        }
    }

    fn emit_wav(
        &self,
        resp: ureq::Response,
        epoch: u64,
        on_chunk: &Channel<VoiceChunk>,
        captured: &mut CapturedAudio,
    ) -> Result<u32, String> {
        let mut bytes = Vec::new();
        resp.into_reader()
            .take(32 * 1024 * 1024)
            .read_to_end(&mut bytes)
            .map_err(|err| format!("failed:读取音频失败 {err}"))?;
        if self.generation.load(Ordering::SeqCst) != epoch {
            return Err("cancelled".into());
        }
        let Some((sample_rate, pcm)) = voice::wav_pcm(&bytes) else {
            return Err("failed:Breeze 没有返回音频".into());
        };
        if pcm.is_empty() {
            return Err("failed:Breeze 没有返回音频".into());
        }
        send_pcm(on_chunk, sample_rate, &pcm)?;
        captured.sample_rate = sample_rate;
        captured.pcm = pcm;
        captured.complete = true;
        Ok(1)
    }

    fn emit_frames(
        &self,
        frames: Vec<voice::StreamFrame>,
        sample_rate: u32,
        on_chunk: &Channel<VoiceChunk>,
        sent: &mut u32,
        captured: &mut CapturedAudio,
    ) -> Result<(), String> {
        for frame in frames {
            match frame {
                voice::StreamFrame::Pcm(pcm) => {
                    if pcm.is_empty() {
                        continue;
                    }
                    send_pcm(on_chunk, sample_rate, &pcm)?;
                    *sent += 1;
                    if captured.pcm.is_empty() {
                        captured.sample_rate = sample_rate;
                    }
                    captured.pcm.extend_from_slice(&pcm);
                }
                voice::StreamFrame::End => {}
                voice::StreamFrame::Status(text) => {
                    captured.failed = true;
                    if *sent > 0 {
                        return Ok(());
                    }
                    if text.contains("cancelled") {
                        return Err("cancelled".into());
                    }
                    return Err(format!("failed:{text}"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct CapturedAudio {
    sample_rate: u32,
    pcm: Vec<u8>,
    failed: bool,
    complete: bool,
}

fn send_pcm(on_chunk: &Channel<VoiceChunk>, sample_rate: u32, pcm: &[u8]) -> Result<(), String> {
    on_chunk
        .send(VoiceChunk {
            sample_rate,
            pcm_base64: base64::engine::general_purpose::STANDARD.encode(pcm),
        })
        .map_err(|err| format!("failed:无法把音频交给界面 {err}"))
}

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(1))
        .timeout_read(timeout)
        .timeout_write(Duration::from_secs(10))
        .build()
}