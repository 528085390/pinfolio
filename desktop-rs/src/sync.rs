use crate::drafts::{Draft, Queue, State, MAX_ID};
use regex::Regex;
use reqwest::{blocking::Client, header::COOKIE, redirect, retry};
use serde_json::{json, Value};
use std::{
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use unicode_normalization::UnicodeNormalization;

pub struct Reply(pub u16, pub Value);
pub type Request<'a> = dyn FnMut(&str, Option<Value>) -> Option<Reply> + 'a;

pub fn client() -> reqwest::Result<Client> {
    Client::builder()
        .redirect(redirect::Policy::none())
        .retry(retry::never())
        .timeout(Duration::from_secs(10))
        .build()
}

pub fn request(
    client: &Client,
    base: &str,
    session: Option<&str>,
    path: &str,
    body: Option<Value>,
) -> Option<Reply> {
    let url = format!("{base}/api/{path}");
    let mut req = match body {
        Some(data) => client.post(url).json(&data),
        None => client.get(url),
    };
    if let Some(token) = session {
        req = req.header(COOKIE, format!("pb_session={token}"));
    }
    let response = req.header("Cache-Control", "no-store").send().ok()?;
    let code = response.status().as_u16();
    let data = if response.status().is_success() {
        response.json().ok()?
    } else {
        Value::Null
    };
    Some(Reply(code, data))
}

fn expected(content: &str) -> String {
    static IGNORE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\p{Default_Ignorable_Code_Point}").expect("Unicode property")
    });
    IGNORE
        .replace_all(content, "")
        .nfkc()
        .collect::<String>()
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
        .to_owned()
}

fn valid_id(value: &Value) -> bool {
    value.as_u64().is_some_and(|n| (1..=MAX_ID).contains(&n))
}

enum ResultState {
    Done,
    Review(State),
    Offline,
    Login,
    Limited,
}

fn submit(d: &Draft, api: &mut Request<'_>) -> ResultState {
    use ResultState::*;
    let i = &d.input;
    let note = i.incident.is_empty();
    let path = format!("incidents/{}", i.incident);
    let response = if note {
        api(
            "notes",
            Some(json!({"content": i.content, "pinned": i.pinned})),
        )
    } else {
        api(&format!("{path}/note"), Some(json!({"content": i.content})))
    };
    let (code, result) = match response {
        Some(Reply(401, _)) => return Login,
        Some(Reply(429, _)) => return Limited,
        Some(Reply(400..=499, _)) => return Review(State::Rejected),
        Some(Reply(code @ 200..=299, data)) => (code, data),
        _ => return Offline,
    };
    if note {
        return if code == 201 && valid_id(&result["id"]) {
            Done
        } else {
            Review(State::Uncertain)
        };
    }
    // 相同故障可能已由另一客户端关联。只在 ID 和规范化摘要同时一致时确认。
    let detail = match api(&path, None) {
        Some(Reply(200..=299, data)) => data,
        Some(Reply(429, _)) => return Limited,
        Some(Reply(401, _)) => return Login,
        _ => return Offline,
    };
    let linked = &detail["note"];
    if valid_id(&result["noteId"])
        && linked["id"] == result["noteId"]
        && linked["content"].as_str() == Some(expected(&i.content).as_str())
    {
        Done
    } else {
        Review(State::Conflict)
    }
}

// 单个工作线程拥有网络请求。等待服务时释放队列锁，浮窗仍能保存或查看其他条目。
// 返回值仅指服务可达，可以让离线等待页转到登录页。
pub fn run(queue: Option<&Mutex<Queue>>, api: &mut Request<'_>) -> bool {
    if queue.is_some_and(|q| !q.lock().unwrap().ready(Instant::now())) {
        return false;
    }
    let auth = api("auth/state", None);
    let reachable = matches!(&auth, Some(Reply(200..=299, data)) if data["authed"].is_boolean());
    let Some(queue) = queue else { return reachable };
    {
        let mut q = queue.lock().unwrap();
        match auth {
            Some(Reply(429, _)) => q.limit(Instant::now()),
            Some(Reply(_, data)) if reachable => {
                q.connection = if data["authed"] == true
                    && (data["demo"].is_null() || data["demo"] == false)
                {
                    "online"
                } else {
                    "login"
                };
            }
            _ => q.connection = "offline",
        }
        if q.connection != "online" {
            return reachable;
        }
    }
    loop {
        let draft = queue.lock().unwrap().begin();
        let Ok(Some(draft)) = draft else { break };
        let result = submit(&draft, api);
        let mut q = queue.lock().unwrap();
        let state = match result {
            ResultState::Done => None,
            ResultState::Review(state) => Some(state),
            ResultState::Offline => {
                q.connection = "offline";
                Some(draft.state)
            }
            ResultState::Limited => {
                q.limit(Instant::now());
                Some(State::Pending)
            }
            ResultState::Login => {
                q.connection = "login";
                Some(State::Pending)
            }
        };
        if q.finish(state).is_err() || q.connection != "online" {
            break;
        }
        q.reset_limit();
    }
    reachable
}
