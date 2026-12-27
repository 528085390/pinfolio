use crate::{
    drafts::{Input, Queue},
    storage::Store,
    sync::{run, Reply},
};
use serde_json::{json, Value};
use std::{
    fs,
    sync::Mutex,
    time::{Duration, Instant},
};
use tempfile::{tempdir, TempDir};

const SITE: &str = "https://example.org/app";

fn store(dir: &TempDir) -> Store {
    Store::new(dir.path(), SITE)
}
fn open(dir: &TempDir) -> Mutex<Queue> {
    Mutex::new(Queue::open(store(dir)).unwrap())
}
fn input(incident: &str, content: &str) -> Input {
    Input {
        incident: incident.into(),
        content: content.into(),
        pinned: true,
    }
}
fn add(q: &Mutex<Queue>, incident: &str, content: &str) {
    q.lock()
        .unwrap()
        .save(Some(input(incident, content)), None, false)
        .unwrap();
}
fn view(q: &Mutex<Queue>) -> Value {
    q.lock().unwrap().status(None)
}
fn auth() -> Option<Reply> {
    Some(Reply(200, json!({"authed":true,"demo":null})))
}

#[test]
fn encrypted_reopen_path_isolation_and_corruption() {
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "", "sensitive marker");
    let path = store(&dir).path;
    let mut bytes = fs::read(&path).unwrap();
    assert!(!String::from_utf8_lossy(&bytes).contains("sensitive marker"));
    assert_eq!(view(&open(&dir))["pending"]["content"], "sensitive marker");
    let other = Store::new(dir.path(), "https://example.org/other");
    assert_ne!(other.path, path);
    assert!(other.load().unwrap().is_empty());
    bytes[0] ^= 1;
    fs::write(&path, &bytes).unwrap();
    assert!(Queue::open(store(&dir)).is_err());
    assert_eq!(fs::read(path).unwrap(), bytes);
}

#[test]
fn no_post_if_uncertain_cannot_be_committed() {
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "", "one");
    fs::create_dir(store(&dir).path.with_extension("bin.tmp")).unwrap();
    run(Some(&q), &mut |path, _| {
        assert_eq!(path, "auth/state");
        auth()
    });
    assert_eq!(view(&q)["connection"], "storage");
    assert_eq!(view(&open(&dir))["pending"]["content"], "one");
}

#[test]
fn lost_local_ack_after_success_requires_review_after_restart() {
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "", "already sent");
    run(Some(&q), &mut |path, _| {
        if path == "auth/state" {
            return auth();
        }
        assert_eq!(path, "notes");
        // 服务已写入，但删除本地副本的原子替换失败。
        fs::create_dir(store(&dir).path.with_extension("bin.tmp")).unwrap();
        Some(Reply(201, json!({"id":13})))
    });
    assert_eq!(view(&q)["connection"], "storage");
    let q = open(&dir);
    run(Some(&q), &mut |path, _| {
        assert_eq!(path, "auth/state");
        auth()
    });
    let review = &view(&q)["review"];
    assert_eq!(review["state"], "uncertain");
    assert_eq!(review["content"], "already sent");
}

#[cfg(target_os = "linux")]
#[test]
fn missing_or_exposed_key_preserves_ciphertext() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "", "keep");
    let path = store(&dir).path;
    let key = path.with_extension("key");
    let original = fs::read(&path).unwrap();
    fs::set_permissions(&key, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(Queue::open(store(&dir)).is_err());
    fs::remove_file(&key).unwrap();
    assert!(Queue::open(store(&dir)).is_err());
    assert!(q
        .lock()
        .unwrap()
        .save(Some(input("", "next")), None, false)
        .is_err());
    assert!(!key.exists());
    assert_eq!(fs::read(path).unwrap(), original);
}

#[test]
fn ambiguous_note_is_never_automatically_replayed() {
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "", "one");
    run(Some(&q), &mut |path, body| {
        if path == "auth/state" {
            return auth();
        }
        assert_eq!(path, "notes");
        assert_eq!(body.unwrap(), json!({"content":"one","pinned":true}));
        assert_eq!(view(&open(&dir))["review"]["state"], "uncertain");
        let id = serde_json::from_value(view(&q)["sending"].clone()).unwrap();
        assert!(q.lock().unwrap().save(None, Some(id), false).is_err());
        add(&q, "", "two");
        None
    });
    let q = open(&dir);
    let mut posts = 0;
    for _ in 0..2 {
        run(Some(&q), &mut |path, body| {
            if path == "auth/state" {
                return auth();
            }
            assert_eq!(body.unwrap()["content"], "two");
            posts += 1;
            Some(Reply(201, json!({"id":3})))
        });
    }
    assert_eq!(posts, 1);
    let status = view(&q);
    assert_eq!(status["count"], 1);
    let id = serde_json::from_value(status["review"]["id"].clone()).unwrap();
    let mut queue = q.lock().unwrap();
    assert!(queue.save(Some(input("1", "x")), Some(id), false).is_err());
    queue
        .save(Some(input("", "resubmit")), Some(id), false)
        .unwrap();
    assert!(queue.save(None, Some(id), false).is_err());
}

#[test]
fn incident_retry_checks_id_and_normalized_text() {
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "22", "Ａ\u{200b}摘要");
    run(Some(&q), &mut |path, _| {
        if path == "auth/state" {
            auth()
        } else {
            None
        }
    });
    let q = open(&dir);
    assert_eq!(view(&q)["pending"]["incident"], "22");
    let mut posts = 0;
    for _ in 0..2 {
        run(Some(&q), &mut |path, body| match path {
            "auth/state" => auth(),
            "incidents/22/note" => {
                assert_eq!(body.unwrap(), json!({"content":"Ａ\u{200b}摘要"}));
                posts += 1;
                Some(Reply(200, json!({"noteId":7})))
            }
            "incidents/22" => Some(Reply(200, json!({"note":{"id":7,"content":"A摘要"}}))),
            _ => panic!("unexpected path"),
        });
    }
    assert_eq!(posts, 1);
    assert_eq!(view(&open(&dir))["count"], 0);
}

#[test]
fn different_review_retained_without_overwrite() {
    for note in [
        json!({"id":7,"content":"other"}),
        json!({"id":8,"content":"mine"}),
    ] {
        let dir = tempdir().unwrap();
        let q = open(&dir);
        add(&q, "42", "mine");
        run(Some(&q), &mut |path, _| match path {
            "auth/state" => auth(),
            "incidents/42/note" => Some(Reply(200, json!({"noteId":7}))),
            "incidents/42" => Some(Reply(200, json!({"note":note}))),
            _ => panic!("unexpected path"),
        });
        let q = open(&dir);
        run(Some(&q), &mut |path, _| {
            assert_eq!(path, "auth/state");
            auth()
        });
        let item = &view(&q)["review"];
        assert_eq!(item["state"], "conflict");
        assert_eq!(item["content"], "mine");
    }
}

#[test]
fn login_demo_rate_limits_and_http_results() {
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "", "keep");
    for state in [json!({"authed":false}), json!({"authed":true,"demo":{}})] {
        run(Some(&q), &mut |path, _| {
            assert_eq!(path, "auth/state");
            Some(Reply(200, state.clone()))
        });
        assert_eq!(view(&q)["connection"], "login");
    }
    for code in [401, 429] {
        run(Some(&q), &mut |path, _| {
            if path == "auth/state" {
                auth()
            } else {
                Some(Reply(code, Value::Null))
            }
        });
        assert_eq!(view(&open(&dir))["pending"]["content"], "keep");
    }
    run(Some(&q), &mut |_, _| panic!("backoff bypassed"));
    let now = Instant::now();
    for secs in [60, 120, 240, 300, 300] {
        let mut q = q.lock().unwrap();
        q.limit(now);
        assert!(!q.ready(now + Duration::from_secs(secs - 1)));
        assert!(q.ready(now + Duration::from_secs(secs)));
    }
    for (code, expected) in [
        (400, "rejected"),
        (200, "uncertain"),
        (201, "uncertain"),
        (503, "uncertain"),
    ] {
        let dir = tempdir().unwrap();
        let q = open(&dir);
        add(&q, "", "keep");
        run(Some(&q), &mut |path, _| {
            if path == "auth/state" {
                auth()
            } else {
                Some(Reply(code, json!({"id":0})))
            }
        });
        assert_eq!(view(&q)["review"]["state"], expected);
    }
}

#[test]
fn note_limit_preserves_existing_drafts_and_counts_utf16() {
    use crate::drafts::{Draft, State, MAX_NOTE_UNITS};
    let dir = tempdir().unwrap();
    let exact = "📌".repeat(MAX_NOTE_UNITS / 2);
    let oversized = input("", &(exact.clone() + "x"));
    let old = Draft {
        id: uuid::Uuid::new_v4(),
        state: State::Uncertain,
        input: oversized.clone(),
    };
    let id = old.id;
    store(&dir).commit(&[old]).unwrap();
    let q = open(&dir);
    assert_eq!(view(&q)["maxNoteUnits"], MAX_NOTE_UNITS);
    assert!(q
        .lock()
        .unwrap()
        .save(Some(oversized), Some(id), false)
        .is_err());
    assert_eq!(view(&open(&dir))["review"]["content"], exact.clone() + "x");
    add(&q, "", &exact);
    assert_eq!(view(&open(&dir))["pending"]["content"], exact);
}

#[test]
fn pending_preview_cannot_delete_inflight_and_validates_utf16() {
    assert!(!input("01", "a").valid());
    assert!(!input("9007199254740992", "a").valid());
    assert!(!input("1", &"📌".repeat(2001)).valid());
    let dir = tempdir().unwrap();
    let q = open(&dir);
    add(&q, "1", "first");
    add(&q, "", "second");
    let mut q = q.lock().unwrap();
    let draft = q.begin().unwrap().unwrap();
    assert!(q.begin().is_err());
    assert!(q.save(None, Some(draft.id), true).is_err());
    let second = serde_json::from_value(q.status(None)["pending"]["id"].clone()).unwrap();
    q.save(None, Some(second), true).unwrap();
    assert_eq!(q.status(None)["count"], 1);
}
