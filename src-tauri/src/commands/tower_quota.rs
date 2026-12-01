use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use ide_ssh::secrets::SecretFile;
use serde::{Deserialize, Serialize};
use tauri::State;

const QUOTA_URL: &str = "https://tower-ai.yottastudios.com/zi/webapi/user-quota/zetta_ai";
const SECRET_KEY: &str = "tower-ai-quota-headers";
const MAX_CREDENTIAL_BYTES: usize = 32 * 1024;

#[derive(Deserialize)]
struct QuotaResponse {
    code: i32,
    quota: Quota,
}

#[derive(Deserialize, Serialize)]
struct Quota {
    daily_total_limit_usd: f64,
    daily_total_used_usd: f64,
    tiers: Vec<Tier>,
}

#[derive(Deserialize, Serialize)]
struct Tier {
    tier: String,
    daily_limit_usd: f64,
    daily_used_usd: f64,
    window_limit_usd: f64,
    window_used_usd: f64,
    window_reset_in_sec: Option<u64>,
}

/// 解析并校验额度接口凭据
fn credential_headers(input: &str) -> IdeResult<Vec<(String, String)>> {
    if input.len() > MAX_CREDENTIAL_BYTES {
        return Err(IdeError::invalid("Credentials are too long"));
    }
    // 解析并校验额度接口凭据
    let text = ide_http::curl::from_curl(input).ok_or_else(|| IdeError::invalid("Paste a valid cURL command"))?;
    let parsed = ide_http::parse::parse(&text);
    let request = parsed.requests.first().ok_or_else(|| IdeError::invalid("Missing request"))?;
    if parsed.requests.len() != 1 || request.block.method != "GET" || request.block.url != QUOTA_URL {
        return Err(IdeError::invalid("The cURL command must target the Tower AI quota endpoint"));
    }
    let headers: Vec<_> = request
        .headers
        .iter()
        .filter_map(|(name, value)| {
            let name = name.to_ascii_lowercase();
            matches!(name.as_str(), "cookie" | "token" | "x-lobe-chat-auth" | "x-auth-detail" | "authorization")
                .then(|| (name, value.clone()))
        })
        .collect();
    if headers.is_empty()
        || !headers.iter().any(|(name, _)| matches!(name.as_str(), "cookie" | "token" | "authorization"))
    {
        return Err(IdeError::invalid("The cURL command has no authentication credentials"));
    }
    for (name, value) in &headers {
        reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| IdeError::invalid("Invalid credential header"))?;
        reqwest::header::HeaderValue::from_str(value).map_err(|_| IdeError::invalid("Invalid credential header"))?;
    }
    Ok(headers)
}

/// 获取并校验额度数据
async fn fetch_quota(headers: &[(String, String)]) -> IdeResult<String> {
    let client = ide_http::client::shared_without_redirects()?;
    let mut request = client.get(QUOTA_URL).timeout(std::time::Duration::from_secs(15));
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let response = request.send().await.map_err(|_| IdeError::unavailable("Cannot reach Tower AI"))?;
    if !response.status().is_success() {
        return Err(IdeError::unavailable("Tower AI credentials or request failed"));
    }
    let text = response.text().await.map_err(|_| IdeError::unavailable("Cannot read Tower AI response"))?;
    let response: QuotaResponse =
        serde_json::from_str(&text).map_err(|_| IdeError::unavailable("Invalid Tower AI response"))?;
    if response.code != 0 || !response.quota.tiers.iter().any(|tier| tier.tier.eq_ignore_ascii_case("t1")) {
        return Err(IdeError::unavailable("Tower AI quota is unavailable"));
    }
    serde_json::to_string(&response.quota).map_err(|_| IdeError::internal("Cannot encode Tower AI quota"))
}

/// 读取已保存凭据并查询额度
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn tower_quota_get(state: State<'_, AppState>) -> IdeResult<String> {
    let store = SecretFile::new(state.host.data_dir.join("tower-ai-credentials.json"));
    let secret =
        store.get(SECRET_KEY).ok_or_else(|| IdeError::unavailable("Tower AI credentials are not configured"))?;
    let headers: Vec<(String, String)> =
        serde_json::from_str(&secret).map_err(|_| IdeError::invalid("Invalid stored Tower AI credentials"))?;
    // 获取并校验额度数据
    fetch_quota(&headers).await
}

/// 校验并保存凭据后返回额度
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn tower_quota_save(state: State<'_, AppState>, input: String) -> IdeResult<String> {
    // 解析并校验额度接口凭据
    let headers = credential_headers(&input)?;
    // 获取并校验额度数据
    let quota = fetch_quota(&headers).await?;
    let secret = serde_json::to_string(&headers).map_err(|_| IdeError::internal("Cannot encode credentials"))?;
    let store = SecretFile::new(state.host.data_dir.join("tower-ai-credentials.json"));
    store.set(SECRET_KEY, &secret)?;
    if store.get(SECRET_KEY).as_deref() != Some(secret.as_str()) {
        return Err(IdeError::unavailable("Cannot verify saved credentials"));
    }
    Ok(quota)
}

ide_command::desktop_domain!(tower_quota_get, tower_quota_save);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_authentication_headers_for_the_fixed_endpoint() {
        let input = format!("curl '{QUOTA_URL}' -H 'Cookie: session=example' -H 'Token: abc' -H 'User-Agent: ignored'");
        // 解析并校验额度接口凭据
        let headers = credential_headers(&input).unwrap();
        assert_eq!(headers, [("cookie".into(), "session=example".into()), ("token".into(), "abc".into())]);
    }

    #[test]
    fn rejects_other_destinations_and_unauthenticated_requests() {
        // 解析并校验额度接口凭据
        assert!(credential_headers("curl 'https://example.com/' -H 'Cookie: session=example'").is_err());
        // 解析并校验额度接口凭据
        assert!(credential_headers(&format!("curl '{QUOTA_URL}' -H 'Accept: application/json'")).is_err());
    }

    #[test]
    fn accepts_multiline_browser_curl() {
        let input =
            format!("curl '{QUOTA_URL}' \\\n  -H 'Cookie: session=example' \\\n  -H 'X-Lobe-Chat-Auth: token-value'");
        // 解析并校验额度接口凭据
        let headers = credential_headers(&input).unwrap();
        assert_eq!(headers.len(), 2);
        assert_eq!(headers[1].0, "x-lobe-chat-auth");
    }
}
