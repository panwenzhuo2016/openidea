use super::tower_quota_store::{read_secret, save_secret};
use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult};
use ide_ssh::secrets::SecretFile;
use serde::{Deserialize, Serialize};
use tauri::State;

const QUOTA_URL: &str = "https://tower-ai.yottastudios.com/zi/webapi/user-quota/zetta_ai";
const PRIVATE_QUOTA_URL: &str = "http://tower-ai-private.yottastudios.com/zi/webapi/user-quota/zetta_ai";
const PRIVATE_HTTPS_QUOTA_URL: &str = "https://tower-ai-private.yottastudios.com/zi/webapi/user-quota/zetta_ai";
const MAX_CREDENTIAL_BYTES: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum TowerEndpoint {
    Public,
    Private,
    PrivateHttps,
}

impl TowerEndpoint {
    /// 获取固定额度接口地址
    fn quota_url(self) -> &'static str {
        match self {
            Self::Public => QUOTA_URL,
            Self::Private => PRIVATE_QUOTA_URL,
            Self::PrivateHttps => PRIVATE_HTTPS_QUOTA_URL,
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
struct TowerCredentials {
    endpoint: TowerEndpoint,
    headers: Vec<(String, String)>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SavedCredentials {
    Current(TowerCredentials),
    Legacy(Vec<(String, String)>),
}

#[derive(Deserialize)]
struct QuotaResponse {
    code: i32,
    quota: Option<Quota>,
}

#[derive(Deserialize)]
struct Quota {
    daily_total_limit_usd: f64,
    daily_total_used_usd: f64,
    tiers: Vec<Tier>,
}

#[derive(Deserialize)]
struct Tier {
    tier: String,
    daily_limit_usd: f64,
    daily_used_usd: f64,
    window_limit_usd: f64,
    window_used_usd: f64,
    window_reset_in_sec: Option<u64>,
}

/// 解析并校验额度接口凭据
fn credential_headers(input: &str) -> IdeResult<TowerCredentials> {
    if input.len() > MAX_CREDENTIAL_BYTES {
        return Err(IdeError::invalid("Tower AI credentials are too long"));
    }
    // 解析并校验额度接口凭据
    let text =
        ide_http::curl::from_curl(input).ok_or_else(|| IdeError::invalid("Paste a valid Tower AI cURL command"))?;
    let parsed = ide_http::parse::parse(&text);
    let request = parsed.requests.first().ok_or_else(|| IdeError::invalid("Paste a valid Tower AI cURL command"))?;
    let url = reqwest::Url::parse(&request.block.url)
        .map_err(|_| IdeError::invalid("Paste a valid Tower AI cURL command"))?;
    if parsed.requests.len() != 1
        || request.block.method != "GET"
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(IdeError::invalid("Use a cURL request from Tower AI"));
    }
    let endpoint = match (url.scheme(), url.host_str(), url.port_or_known_default()) {
        ("https", Some("tower-ai.yottastudios.com"), Some(443)) => TowerEndpoint::Public,
        ("http", Some("tower-ai-private.yottastudios.com"), Some(80)) => TowerEndpoint::Private,
        ("https", Some("tower-ai-private.yottastudios.com"), Some(443)) => TowerEndpoint::PrivateHttps,
        _ => return Err(IdeError::invalid("Use a cURL request from Tower AI")),
    };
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
            .map_err(|_| IdeError::invalid("Invalid Tower AI credential header"))?;
        reqwest::header::HeaderValue::from_str(value)
            .map_err(|_| IdeError::invalid("Invalid Tower AI credential header"))?;
    }
    Ok(TowerCredentials { endpoint, headers })
}

/// 获取并校验额度数据
async fn fetch_quota(credentials: &TowerCredentials) -> IdeResult<String> {
    let client = ide_http::client::shared_without_redirects()?;
    // 获取固定额度接口地址
    let mut request = client.get(credentials.endpoint.quota_url()).timeout(std::time::Duration::from_secs(15));
    for (name, value) in &credentials.headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let response = request.send().await.map_err(|_| {
        tracing::warn!(service = "tower-ai", stage = "network", "quota request failed");
        IdeError::unavailable("Cannot reach Tower AI")
    })?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED || response.status() == reqwest::StatusCode::FORBIDDEN {
        tracing::warn!(service = "tower-ai", status = response.status().as_u16(), "quota credentials rejected");
        return Err(IdeError::unavailable("Tower AI rejected the credentials"));
    }
    if !response.status().is_success() {
        tracing::warn!(service = "tower-ai", status = response.status().as_u16(), "quota request failed");
        return Err(IdeError::unavailable("Tower AI quota request failed"));
    }
    let text = response.text().await.map_err(|_| IdeError::unavailable("Cannot read Tower AI response"))?;
    // 解析并校验额度响应
    parse_quota(&text)
}

/// 读取并兼容旧格式凭据
fn decode_credentials(secret: &str) -> IdeResult<TowerCredentials> {
    let saved: SavedCredentials =
        serde_json::from_str(secret).map_err(|_| IdeError::invalid("Invalid stored Tower AI credentials"))?;
    Ok(match saved {
        SavedCredentials::Current(credentials) => credentials,
        SavedCredentials::Legacy(headers) => TowerCredentials { endpoint: TowerEndpoint::Public, headers },
    })
}

/// 解析并校验额度响应
fn parse_quota(text: &str) -> IdeResult<String> {
    let response: QuotaResponse =
        serde_json::from_str(text).map_err(|_| IdeError::unavailable("Invalid Tower AI response"))?;
    if response.code != 0 {
        tracing::warn!(service = "tower-ai", code = response.code, "quota request rejected");
        return Err(IdeError::unavailable("Tower AI quota request was rejected"));
    }
    let quota = response.quota.ok_or_else(|| IdeError::unavailable("Invalid Tower AI response"))?;
    if !quota.tiers.iter().any(|tier| tier.tier.eq_ignore_ascii_case("t1")) {
        return Err(IdeError::unavailable("Tower AI quota is unavailable"));
    }
    Ok(text.to_owned())
}

/// 读取已保存凭据并查询额度
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn tower_quota_get(state: State<'_, AppState>) -> IdeResult<String> {
    let store = SecretFile::new(state.host.data_dir.join("tower-ai-credentials.json"));
    // 读取分段或旧格式凭据
    let secret = read_secret(&store)?;
    // 读取并兼容旧格式凭据
    let credentials = decode_credentials(&secret)?;
    // 获取并校验额度数据
    fetch_quota(&credentials).await
}

/// 校验并保存凭据后返回额度
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn tower_quota_save(state: State<'_, AppState>, input: String) -> IdeResult<String> {
    // 解析并校验额度接口凭据
    let credentials = credential_headers(&input)?;
    // 获取并校验额度数据
    let quota = fetch_quota(&credentials).await?;
    let secret = serde_json::to_string(&credentials).map_err(|_| IdeError::internal("Cannot encode credentials"))?;
    let store = SecretFile::new(state.host.data_dir.join("tower-ai-credentials.json"));
    // 分段保存凭据并反查
    save_secret(&store, &secret).map_err(|error| {
        tracing::warn!(service = "tower-ai", stage = "credential_store", "could not save quota credentials");
        error
    })?;
    // 读取分段或旧格式凭据
    if read_secret(&store)? != secret {
        return Err(IdeError::unavailable("Cannot save Tower AI credentials securely"));
    }
    Ok(quota)
}

ide_command::desktop_domain!(tower_quota_get, tower_quota_save);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    /// 只保留允许的认证请求头
    fn accepts_only_authentication_headers_for_the_fixed_endpoint() {
        let input = format!("curl '{QUOTA_URL}' -H 'Cookie: session=example' -H 'Token: abc' -H 'User-Agent: ignored'");
        // 解析并校验额度接口凭据
        let credentials = credential_headers(&input).unwrap();
        assert_eq!(credentials.endpoint, TowerEndpoint::Public);
        assert_eq!(credentials.headers, [("cookie".into(), "session=example".into()), ("token".into(), "abc".into())]);
    }

    #[test]
    fn rejects_other_destinations_and_unauthenticated_requests() {
        // 解析并校验额度接口凭据
        assert!(credential_headers("curl 'https://example.com/' -H 'Cookie: session=example'").is_err());
        // 解析并校验额度接口凭据
        assert!(credential_headers(&format!("curl '{QUOTA_URL}' -H 'Accept: application/json'")).is_err());
    }

    #[test]
    /// 同域请求可提供额度凭据
    fn accepts_a_model_request_from_the_same_origin() {
        let input = "curl 'https://tower-ai.yottastudios.com/zi/webapi/models/zetta_ai' -H 'Cookie: session=example'";
        // 解析并校验额度接口凭据
        assert_eq!(credential_headers(input).unwrap().headers.len(), 1);
        // 解析并校验额度接口凭据
        assert!(credential_headers("curl 'https://tower-ai.yottastudios.com.evil.invalid/' -H 'Cookie: x=y'").is_err());
        // 解析并校验额度接口凭据
        assert!(credential_headers("curl 'http://tower-ai.yottastudios.com/' -H 'Cookie: x=y'").is_err());
    }

    #[test]
    /// 内网凭据选用内网接口并可反查
    fn accepts_private_curl_and_preserves_its_endpoint() {
        let input = format!("curl '{PRIVATE_QUOTA_URL}' \\\n  -b 'session=example' -H 'Token: abc'");
        // 解析并校验额度接口凭据
        let credentials = credential_headers(&input).unwrap();
        assert_eq!(credentials.endpoint, TowerEndpoint::Private);
        assert_eq!(credentials.headers[0], ("cookie".into(), "session=example".into()));
        let secret = serde_json::to_string(&credentials).unwrap();
        // 读取并兼容旧格式凭据
        let restored = decode_credentials(&secret).unwrap();
        assert_eq!(restored.endpoint, TowerEndpoint::Private);
        assert_eq!(restored.headers, credentials.headers);
        // 获取固定额度接口地址
        assert_eq!(restored.endpoint.quota_url(), PRIVATE_QUOTA_URL);
    }

    #[test]
    /// 兼容旧凭据并限制内外网地址
    fn keeps_legacy_credentials_on_the_public_endpoint() {
        // 读取并兼容旧格式凭据
        let restored = decode_credentials(r#"[["cookie","session=example"]]"#).unwrap();
        assert_eq!(restored.endpoint, TowerEndpoint::Public);
        assert_eq!(restored.headers[0], ("cookie".into(), "session=example".into()));
        // 获取固定额度接口地址
        assert_eq!(restored.endpoint.quota_url(), QUOTA_URL);
        // 解析并校验额度接口凭据
        assert_eq!(
            credential_headers(&format!("curl '{PRIVATE_HTTPS_QUOTA_URL}' -b 'session=example'")).unwrap().endpoint,
            TowerEndpoint::PrivateHttps
        );
        // 解析并校验额度接口凭据
        assert!(
            credential_headers("curl 'http://tower-ai-private.yottastudios.com.evil.invalid/' -b 'session=x'").is_err()
        );
        // 解析并校验额度接口凭据
        assert!(credential_headers("curl 'http://tower-ai-private.yottastudios.com:8080/' -b 'session=x'").is_err());
        // 读取并兼容旧格式凭据
        assert!(decode_credentials(r#"{"endpoint":"http://example.com","headers":[["cookie","x=y"]]}"#).is_err());
    }

    #[test]
    /// 拒绝无额度的失败响应
    fn rejects_nonzero_server_code_even_without_quota() {
        // 解析并校验额度响应
        let error = parse_quota(r#"{"code":401,"message":"not signed in"}"#).err().unwrap();
        assert_eq!(error.message, "Tower AI quota request was rejected");
    }

    #[test]
    /// 解析成功的额度响应
    fn reads_quota_from_a_successful_response() {
        let response = r#"{"code":0,"data":{"models":[{"model_id":"example"}]},"quota":{"daily_total_limit_usd":100,"daily_total_used_usd":0.7,"tiers":[{"tier":"t1","display_name":"high","daily_limit_usd":50,"daily_used_usd":0.2,"window_limit_usd":25,"window_used_usd":0.2,"window_reset_in_sec":100}]}}"#;
        // 解析并校验额度响应
        let parsed = parse_quota(response).unwrap();
        assert_eq!(parsed, response);
    }

    #[test]
    /// 支持浏览器多行请求
    fn accepts_multiline_browser_curl() {
        let input =
            format!("curl '{QUOTA_URL}' \\\n  -H 'Cookie: session=example' \\\n  -H 'X-Lobe-Chat-Auth: token-value'");
        // 解析并校验额度接口凭据
        let credentials = credential_headers(&input).unwrap();
        assert_eq!(credentials.headers.len(), 2);
        assert_eq!(credentials.headers[1].0, "x-lobe-chat-auth");
    }
}
