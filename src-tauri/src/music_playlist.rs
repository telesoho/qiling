//! 器灵播放列表：多份曲目顺序，引用曲库里的 track id。
//!
//! JSON 写在应用配置目录的 `music-playlists.json`，写法与曲库相同：
//! 先写临时文件再替换；解析失败则备份后从空列表启动。

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::music_library::MAX_NAME_CHARS;

pub const MAX_PLAYLISTS: usize = 64;
pub const MAX_PLAYLIST_TRACKS: usize = 5000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicPlaylist {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub track_ids: Vec<String>,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicPlaylistView {
    pub playlists: Vec<MusicPlaylist>,
    pub active_id: Option<String>,
    pub storage_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPlaylists {
    #[serde(default = "playlist_version")]
    version: u32,
    #[serde(default)]
    active_id: Option<String>,
    #[serde(default)]
    playlists: Vec<MusicPlaylist>,
}

fn playlist_version() -> u32 {
    1
}

struct PlaylistInner {
    active_id: Option<String>,
    playlists: Vec<MusicPlaylist>,
}

pub struct MusicPlaylistStore {
    path: PathBuf,
    inner: Mutex<PlaylistInner>,
}

impl MusicPlaylistStore {
    pub fn load(path: PathBuf) -> Self {
        let mut inner = PlaylistInner {
            active_id: None,
            playlists: Vec::new(),
        };
        if let Ok(contents) = fs::read_to_string(&path) {
            match serde_json::from_str::<PersistedPlaylists>(&contents) {
                Ok(stored) => {
                    inner.playlists = stored
                        .playlists
                        .into_iter()
                        .filter_map(sanitize_playlist)
                        .take(MAX_PLAYLISTS)
                        .collect();
                    inner.active_id = stored.active_id.filter(|id| {
                        inner.playlists.iter().any(|playlist| playlist.id == *id)
                    });
                }
                Err(_) => backup_broken(&path),
            }
        }
        Self {
            path,
            inner: Mutex::new(inner),
        }
    }

    pub fn view(&self) -> MusicPlaylistView {
        match self.inner.lock() {
            Ok(inner) => self.view_locked(&inner),
            Err(_) => MusicPlaylistView {
                playlists: Vec::new(),
                active_id: None,
                storage_dir: self.storage_dir(),
            },
        }
    }

    pub fn create(&self, name: String) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        if inner.playlists.len() >= MAX_PLAYLISTS {
            return Err("music_playlist_full".to_string());
        }
        let now = now_ms();
        inner.playlists.push(MusicPlaylist {
            id: new_id(),
            name: display_name(&name),
            track_ids: Vec::new(),
            created_at: now,
            updated_at: now,
        });
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn rename(&self, id: &str, name: String) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        let playlist = find_mut(&mut inner, id)?;
        playlist.name = display_name(&name);
        playlist.updated_at = now_ms();
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn delete(&self, id: &str) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        let before = inner.playlists.len();
        inner.playlists.retain(|playlist| playlist.id != id);
        if inner.playlists.len() == before {
            return Err("music_playlist_missing".to_string());
        }
        if inner.active_id.as_deref() == Some(id) {
            inner.active_id = None;
        }
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn set_active(&self, id: Option<String>) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        if let Some(ref playlist_id) = id {
            if !inner.playlists.iter().any(|playlist| playlist.id == *playlist_id) {
                return Err("music_playlist_missing".to_string());
            }
        }
        inner.active_id = id.filter(|value| !value.is_empty());
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn add_tracks(
        &self,
        id: &str,
        track_ids: Vec<String>,
        known: &dyn Fn(&str) -> bool,
    ) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        let playlist = find_mut(&mut inner, id)?;
        for track_id in track_ids {
            let track_id = track_id.trim().to_string();
            if track_id.is_empty() || !known(&track_id) {
                continue;
            }
            if playlist.track_ids.iter().any(|existing| existing == &track_id) {
                continue;
            }
            if playlist.track_ids.len() >= MAX_PLAYLIST_TRACKS {
                return Err("music_playlist_tracks_full".to_string());
            }
            playlist.track_ids.push(track_id);
        }
        playlist.updated_at = now_ms();
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn remove_track(&self, id: &str, track_id: &str) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        let playlist = find_mut(&mut inner, id)?;
        playlist.track_ids.retain(|existing| existing != track_id);
        playlist.updated_at = now_ms();
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn reorder(
        &self,
        id: &str,
        track_id: &str,
        to_index: usize,
    ) -> Result<MusicPlaylistView, String> {
        let mut inner = self.lock()?;
        let playlist = find_mut(&mut inner, id)?;
        let Some(from) = playlist.track_ids.iter().position(|existing| existing == track_id) else {
            return Err("music_track_missing".to_string());
        };
        let item = playlist.track_ids.remove(from);
        let dest = to_index.min(playlist.track_ids.len());
        playlist.track_ids.insert(dest, item);
        playlist.updated_at = now_ms();
        self.save_locked(&inner)?;
        Ok(self.view_locked(&inner))
    }

    pub fn drop_track(&self, track_id: &str) -> Result<(), String> {
        let mut inner = self.lock()?;
        let mut changed = false;
        for playlist in &mut inner.playlists {
            let before = playlist.track_ids.len();
            playlist.track_ids.retain(|existing| existing != track_id);
            if playlist.track_ids.len() != before {
                playlist.updated_at = now_ms();
                changed = true;
            }
        }
        if changed {
            self.save_locked(&inner)?;
        }
        Ok(())
    }

    pub fn drop_all_tracks(&self) -> Result<(), String> {
        let mut inner = self.lock()?;
        let mut changed = false;
        for playlist in &mut inner.playlists {
            if !playlist.track_ids.is_empty() {
                playlist.track_ids.clear();
                playlist.updated_at = now_ms();
                changed = true;
            }
        }
        if changed {
            self.save_locked(&inner)?;
        }
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, PlaylistInner>, String> {
        self.inner
            .lock()
            .map_err(|_| "music_library_unavailable".to_string())
    }

    fn view_locked(&self, inner: &PlaylistInner) -> MusicPlaylistView {
        MusicPlaylistView {
            playlists: inner.playlists.clone(),
            active_id: inner.active_id.clone(),
            storage_dir: self.storage_dir(),
        }
    }

    fn storage_dir(&self) -> String {
        self.path
            .parent()
            .map(|dir| dir.to_string_lossy().to_string())
            .unwrap_or_default()
    }

    fn save_locked(&self, inner: &PlaylistInner) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|_| "music_library_unavailable".to_string())?;
        }
        let persisted = PersistedPlaylists {
            version: 1,
            active_id: inner.active_id.clone(),
            playlists: inner.playlists.clone(),
        };
        let contents =
            serde_json::to_vec(&persisted).map_err(|_| "music_library_unavailable".to_string())?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, contents).map_err(|_| "music_library_unavailable".to_string())?;
        if fs::rename(&tmp, &self.path).is_err() {
            let _ = fs::remove_file(&self.path);
            fs::rename(&tmp, &self.path).map_err(|_| "music_library_unavailable".to_string())?;
        }
        Ok(())
    }
}

fn find_mut<'a>(inner: &'a mut PlaylistInner, id: &str) -> Result<&'a mut MusicPlaylist, String> {
    inner
        .playlists
        .iter_mut()
        .find(|playlist| playlist.id == id)
        .ok_or_else(|| "music_playlist_missing".to_string())
}

fn sanitize_playlist(mut playlist: MusicPlaylist) -> Option<MusicPlaylist> {
    playlist.id = playlist.id.trim().to_string();
    if playlist.id.is_empty() {
        return None;
    }
    playlist.name = display_name(&playlist.name);
    let mut seen = std::collections::HashSet::new();
    playlist.track_ids.retain(|id| {
        let id = id.trim();
        !id.is_empty() && seen.insert(id.to_string())
    });
    playlist.track_ids.truncate(MAX_PLAYLIST_TRACKS);
    Some(playlist)
}

fn display_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return "未命名列表".to_string();
    }
    trimmed.chars().take(MAX_NAME_CHARS).collect()
}

fn new_id() -> String {
    format!("pl-{}", Uuid::new_v4().simple())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn backup_broken(path: &Path) {
    let stamp = now_ms();
    let backup = path.with_file_name(format!("music-playlists.broken-{stamp}.json"));
    let _ = fs::rename(path, backup);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(tag: &str) -> PathBuf {
        let root = std::env::var("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("target")
                    .join("tmp")
            });
        let dir = root.join(format!("qiling-playlist-{tag}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir.join("music-playlists.json")
    }

    #[test]
    fn creates_adds_reorders_and_persists() {
        let path = temp_path("crud");
        let store = MusicPlaylistStore::load(path.clone());
        let view = store.create("夜跑".into()).unwrap();
        let id = view.playlists[0].id.clone();
        store
            .add_tracks(&id, vec!["a".into(), "b".into(), "a".into()], &|_| true)
            .unwrap();
        store.reorder(&id, "b", 0).unwrap();
        store.set_active(Some(id.clone())).unwrap();
        let reloaded = MusicPlaylistStore::load(path);
        let view = reloaded.view();
        assert_eq!(view.playlists[0].name, "夜跑");
        assert_eq!(view.playlists[0].track_ids, vec!["b", "a"]);
        assert_eq!(view.active_id.as_deref(), Some(id.as_str()));
    }

    #[test]
    fn drops_library_tracks_from_every_playlist() {
        let path = temp_path("drop");
        let store = MusicPlaylistStore::load(path);
        let id = store.create("全部".into()).unwrap().playlists[0].id.clone();
        store
            .add_tracks(&id, vec!["keep".into(), "gone".into()], &|_| true)
            .unwrap();
        store.drop_track("gone").unwrap();
        assert_eq!(store.view().playlists[0].track_ids, vec!["keep"]);
    }
}
