use crate::storage::Store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    io,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const MAX_ID: u64 = 9_007_199_254_740_991;
pub const MAX_NOTE_UNITS: usize = 100_000;

#[derive(Clone, Serialize, Deserialize)]
pub struct Input {
    pub content: String,
    pub incident: String,
    pub pinned: bool,
}

impl Input {
    pub fn valid(&self) -> bool {
        self.valid_stored()
            && (!self.incident.is_empty()
                || self.content.trim().encode_utf16().count() <= MAX_NOTE_UNITS)
    }

    // 旧版允许更长的普通便签，仍须能打开队列并核对原文。
    pub fn valid_stored(&self) -> bool {
        let id = &self.incident;
        !self.content.trim().is_empty()
            && (id.is_empty()
                || (!id.starts_with('0')
                    && id.bytes().all(|b| b.is_ascii_digit())
                    && id.parse::<u64>().is_ok_and(|n| n <= MAX_ID)
                    && self.content.trim().encode_utf16().count() <= 4000))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Pending,
    Uncertain,
    Conflict,
    Rejected,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Draft {
    pub id: Uuid,
    pub state: State,
    #[serde(flatten)]
    pub input: Input,
}

pub struct Queue {
    store: Store,
    items: Vec<Draft>,
    sending: Option<Uuid>,
    pub connection: &'static str,
    delay: u64,
    retry_at: Option<Instant>,
}

impl Queue {
    pub fn open(store: Store) -> io::Result<Self> {
        Ok(Self {
            items: store.load()?,
            store,
            sending: None,
            connection: "unknown",
            delay: 0,
            retry_at: None,
        })
    }

    pub fn status(&self, after: Option<Uuid>) -> Value {
        let next = |pending: bool| {
            let mut group = self
                .items
                .iter()
                .filter(|d| Some(d.id) != self.sending && (d.state == State::Pending) == pending);
            let first = group.clone().next();
            group
                .find(|d| Some(d.id) == after)
                .and_then(|_| group.next())
                .or(first)
        };
        json!({
            "maxNoteUnits": MAX_NOTE_UNITS,
            "connection": self.connection, "count": self.items.len(), "sending": self.sending,
            "pending": next(true), "review": next(false),
            "stillPending": self.items.iter().any(|d| Some(d.id) == after && d.state == State::Pending)
        })
    }

    fn commit(&mut self, next: Vec<Draft>) -> io::Result<()> {
        if let Err(err) = self.store.commit(&next) {
            self.connection = "storage";
            return Err(err);
        }
        self.items = next;
        Ok(())
    }

    // 预览待发项只能删除。核对项允许显式重发，重新分配 ID 使旧操作失效。
    pub fn save(
        &mut self,
        input: Option<Input>,
        replace: Option<Uuid>,
        pending: bool,
    ) -> io::Result<()> {
        let invalid = io::ErrorKind::InvalidInput;
        if input.as_ref().is_some_and(|i| !i.valid()) {
            return Err(invalid.into());
        }
        let mut next = self.items.clone();
        if let Some(id) = replace {
            let pos = next.iter().position(|d| d.id == id).ok_or(invalid)?;
            let old = &next[pos];
            if self.sending == Some(id)
                || (old.state == State::Pending) != pending
                || input.as_ref().is_some_and(|i| {
                    pending || i.incident.is_empty() != old.input.incident.is_empty()
                })
            {
                return Err(invalid.into());
            }
            next.remove(pos);
        } else if pending || input.is_none() {
            return Err(invalid.into());
        }
        if let Some(mut input) = input {
            input.content = input.content.trim().into();
            input.pinned &= input.incident.is_empty();
            next.push(Draft {
                id: Uuid::new_v4(),
                input,
                state: State::Pending,
            });
        }
        self.commit(next)
    }

    pub fn ready(&self, now: Instant) -> bool {
        self.sending.is_none() && self.retry_at.is_none_or(|t| now >= t)
    }

    pub fn limit(&mut self, now: Instant) {
        self.delay = (2 * self.delay).clamp(30, 300);
        self.retry_at = Some(now + Duration::from_secs(self.delay));
        self.connection = "limited";
    }

    pub fn reset_limit(&mut self) {
        self.delay = 0;
        self.retry_at = None;
    }

    pub fn begin(&mut self) -> io::Result<Option<Draft>> {
        if self.sending.is_some() {
            return Err(io::ErrorKind::WouldBlock.into());
        }
        let Some(pos) = self.items.iter().position(|d| d.state == State::Pending) else {
            self.reset_limit();
            return Ok(None);
        };
        // 普通便签没有幂等键。持久化不确定态成功后，才允许发出请求。
        if self.items[pos].input.incident.is_empty() {
            let mut next = self.items.clone();
            next[pos].state = State::Uncertain;
            self.commit(next)?;
        }
        self.sending = Some(self.items[pos].id);
        Ok(Some(self.items[pos].clone()))
    }

    pub fn finish(&mut self, state: Option<State>) -> io::Result<()> {
        let id = self.sending.take().ok_or(io::ErrorKind::InvalidInput)?;
        let mut next = self.items.clone();
        if let Some(state) = state {
            let d = next
                .iter_mut()
                .find(|d| d.id == id)
                .ok_or(io::ErrorKind::InvalidData)?;
            if d.state == state {
                return Ok(());
            }
            d.state = state;
        } else {
            next.retain(|d| d.id != id);
        }
        self.commit(next)
    }
}
