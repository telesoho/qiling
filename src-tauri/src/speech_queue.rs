use serde::Serialize;
use std::collections::VecDeque;
use std::sync::Mutex;

pub const MAX_PENDING_SPEECHES: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct QueuedSpeech {
    pub id: u64,
    pub source: String,
    pub text: String,
    pub mood: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum QueueError {
    Full,
    LockPoisoned,
    IdExhausted,
}

#[derive(Default)]
struct QueueState {
    next_id: u64,
    pending: VecDeque<QueuedSpeech>,
}

#[derive(Default)]
pub struct SpeechQueue {
    state: Mutex<QueueState>,
}

impl SpeechQueue {
    pub fn enqueue(
        &self,
        source: String,
        text: String,
        mood: String,
    ) -> Result<(QueuedSpeech, usize), QueueError> {
        let mut state = self.state.lock().map_err(|_| QueueError::LockPoisoned)?;
        if state.pending.len() >= MAX_PENDING_SPEECHES {
            return Err(QueueError::Full);
        }
        let id = state
            .next_id
            .checked_add(1)
            .ok_or(QueueError::IdExhausted)?;
        state.next_id = id;
        let item = QueuedSpeech {
            id,
            source,
            text,
            mood,
        };
        state.pending.push_back(item.clone());
        Ok((item, state.pending.len()))
    }

    pub fn take_next(&self) -> Result<Option<QueuedSpeech>, QueueError> {
        self.state
            .lock()
            .map(|mut state| state.pending.pop_front())
            .map_err(|_| QueueError::LockPoisoned)
    }

    pub fn remove(&self, id: u64) -> Result<bool, QueueError> {
        let mut state = self.state.lock().map_err(|_| QueueError::LockPoisoned)?;
        let Some(index) = state.pending.iter().position(|item| item.id == id) else {
            return Ok(false);
        };
        state.pending.remove(index);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::{QueueError, SpeechQueue, MAX_PENDING_SPEECHES};

    fn offer(queue: &SpeechQueue, text: &str) -> u64 {
        queue
            .enqueue("test".into(), text.into(), "neutral".into())
            .unwrap()
            .0
            .id
    }

    #[test]
    fn takes_speeches_in_fifo_order() {
        let queue = SpeechQueue::default();
        let first = offer(&queue, "第一句");
        let second = offer(&queue, "第二句");

        assert_eq!(queue.take_next().unwrap().unwrap().id, first);
        assert_eq!(queue.take_next().unwrap().unwrap().id, second);
        assert!(queue.take_next().unwrap().is_none());
    }

    #[test]
    fn rejects_speeches_when_pending_queue_is_full() {
        let queue = SpeechQueue::default();
        for index in 0..MAX_PENDING_SPEECHES {
            offer(&queue, &index.to_string());
        }

        assert_eq!(
            queue.enqueue("test".into(), "overflow".into(), "neutral".into()),
            Err(QueueError::Full)
        );
    }

    #[test]
    fn can_remove_an_item_if_queue_notification_fails() {
        let queue = SpeechQueue::default();
        let id = offer(&queue, "撤回");

        assert!(queue.remove(id).unwrap());
        assert!(!queue.remove(id).unwrap());
        assert!(queue.take_next().unwrap().is_none());
    }
}
