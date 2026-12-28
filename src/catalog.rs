use crate::{auth::Auth, device, model::*, Error, Host, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn items(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}
fn total(value: &Value) -> Option<f64> {
    value.as_number().and_then(|v| v.as_f64())
}
fn merge(left: &Value, right: &Value) -> Value {
    let mut result = left.as_object().cloned().unwrap_or_default();
    if let Some(values) = right.as_object() {
        result.extend(values.clone());
    }
    Value::Object(result)
}
const MUSICU: &str = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const MUSICS: &str = "https://u.y.qq.com/cgi-bin/musics.fcg";
const SEARCH_BACKOFF_KEY: &str = "search-backoff";
const SEARCH_BACKOFF_MS: u64 = 30_000;
const WEB_REFERER: &str = "https://y.qq.com/";
const DAILY_DIR_ID: u64 = 202;
const LIKED_DIR_ID: u64 = 201;
const FIRST_USER_DIR_ID: u64 = 200;
struct PlaylistCategory {
    id: u64,
    name: String,
    group: String,
}

fn html_text(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&#38;", "&")
        .replace("&#39;", "'")
        .replace("&quot;", "\"")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .trim()
        .to_owned()
}

fn cgi_json(host: &impl Host, url: &str, stage: &str) -> Result<Value> {
    let response = host.http(
        "GET",
        url,
        vec![
            ("Referer".into(), WEB_REFERER.into()),
            ("User-Agent".into(), "Mozilla/5.0".into()),
        ],
        Vec::new(),
        true,
        0,
    )?;
    if !(200..300).contains(&response.status) {
        return Err(Error::new(
            if response.status == 429 {
                "rateLimited"
            } else {
                "network"
            },
            stage,
        ));
    }
    let value: Value =
        serde_json::from_slice(&response.body).map_err(|_| Error::new("invalidData", stage))?;
    let code = safe_integer(&value["code"]).ok_or_else(|| Error::new("invalidData", stage))?;
    if code != 0 {
        return Err(Error::new("sourceUnavailable", stage));
    }
    if let Some(subcode) = value.get("subcode").and_then(safe_integer) {
        if subcode != 0 {
            return Err(Error::new("sourceUnavailable", stage));
        }
    }
    Ok(value)
}

fn playlist_categories(host: &impl Host) -> Result<Vec<PlaylistCategory>> {
    let value = cgi_json(
        host,
        "https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_tag_conf.fcg?format=json&outCharset=utf-8",
        "discovery.categories",
    )?;
    let groups = value["data"]["categories"]
        .as_array()
        .ok_or_else(|| Error::new("invalidData", "discovery.categories"))?;
    let mut result = Vec::new();
    for group in groups {
        let group_name = html_text(&text(&group["categoryGroupName"]));
        for item in items(&group["items"]) {
            let Some(id) = positive_id(&item["categoryId"]) else {
                continue;
            };
            let name = html_text(&text(&item["categoryName"]));
            if group_name.is_empty() || name.is_empty() {
                continue;
            }
            result.push(PlaylistCategory {
                id,
                name,
                group: group_name.clone(),
            });
            if result.len() == 300 {
                return Ok(result);
            }
        }
    }
    if result.is_empty() {
        return Err(Error::new("invalidData", "discovery.categories"));
    }
    Ok(result)
}

fn entities_page(
    values: &[Value],
    kind: &str,
    state: &Page,
    total: Option<f64>,
    more: Option<bool>,
) -> Result<Value> {
    let mut result = Vec::new();
    for value in values.iter().take(state.limit) {
        match entity(value, kind) {
            Ok(value) => result.push(value),
            Err(error) if error.stage == "entity.id" => {}
            Err(error) => return Err(error),
        }
    }
    if !values.is_empty() && result.is_empty() {
        return Err(Error::new("invalidData", "discovery.entities"));
    }
    let has_more = more
        .or_else(|| total.map(|total| ((state.offset + result.len()) as f64) < total))
        .unwrap_or(result.len() == state.limit);
    let cursor = if has_more && !result.is_empty() {
        Some(
            json!({
                "offset": state.offset + result.len(),
                "limit": state.limit,
                "scope": state.scope
            })
            .to_string(),
        )
    } else {
        None
    };
    Ok(json!({
        "type": "entities",
        "data": {"items": result, "nextCursor": cursor}
    }))
}

fn session_music_id(credential: &Value) -> String {
    ["str_musicid", "musicid"]
        .into_iter()
        .map(|key| text(&credential[key]))
        .find(|value| !value.is_empty() && value != "0")
        .unwrap_or_default()
}

fn search_id(host: &impl Host) -> Result<String> {
    let bytes = host.random(16)?;
    if bytes.len() != 16 {
        return Err(Error::new("invalidData", "search.random"));
    }
    let mut group_bytes = [0u8; 8];
    let mut random_bytes = [0u8; 8];
    group_bytes.copy_from_slice(&bytes[..8]);
    random_bytes.copy_from_slice(&bytes[8..]);
    let group = u64::from_le_bytes(group_bytes) % 20 + 1;
    let random = u64::from_le_bytes(random_bytes) % 4_194_305;
    let today = host.now_ms() % 86_400_000;
    Ok(group
        .saturating_mul(18_014_398_509_481_984)
        .saturating_add(random.saturating_mul(4_294_967_296))
        .saturating_add(today)
        .to_string())
}
fn post(host: &impl Host, device: &Value, signed: bool, body: &Value) -> Result<Value> {
    let text = body.to_string();
    let url = if signed {
        format!(
            "{MUSICS}?_={}&sign={}",
            host.now_ms(),
            crate::crypto::zzc_sign(text.as_bytes())
        )
    } else {
        MUSICU.to_owned()
    };
    let response = host.http(
        "POST",
        &url,
        vec![
            ("Content-Type".into(), "application/json".into()),
            ("Cookie".into(), "tmeLoginType=-1;".into()),
            ("User-Agent".into(), device::user_agent(device)),
        ],
        text.into_bytes(),
        true,
        0,
    )?;
    if !(200..300).contains(&response.status) {
        let error = Error::new(
            if response.status == 429 {
                "rateLimited"
            } else {
                "network"
            },
            "catalog.validation",
        );
        return Err(if response.status == 429 {
            error.retry_after(SEARCH_BACKOFF_MS)
        } else {
            error
        });
    }
    serde_json::from_slice(&response.body).map_err(|_| Error::new("invalidData", "rpc.json"))
}
fn anonymous(host: &impl Host, module: &str, method: &str, param: &Value) -> Result<Value> {
    let mut identity = crate::device::ensure(host)?;
    crate::device::cached_session(host, &mut identity)?;
    let overrides = if module == "music.search.SearchCgiService" {
        json!({"tmeAppID":"qqmusiclight","cv":"1003006","v":"1003006"})
    } else {
        json!({})
    };
    let body = json!({
        "comm": crate::device::comm(&identity, None, &overrides),
        "request": {"module": module, "method": method, "param": param}
    });
    post(
        host,
        &identity,
        module == "music.search.SearchCgiService",
        &body,
    )
}
fn rate_limited_body(body: &Value) -> bool {
    crate::model::safe_integer(&body["code"]) == Some(2001)
        || crate::model::safe_integer(&body["request"]["code"]) == Some(2001)
}
fn search_backoff_until(host: &impl Host) -> Option<u64> {
    match host.state_get(SEARCH_BACKOFF_KEY) {
        Ok(Some(value)) => value.parse::<u64>().ok(),
        Ok(None) => None,
        Err(error) => {
            host.diagnostic("search.backoff", "StateRead", &error.code);
            None
        }
    }
}
fn set_search_backoff(host: &impl Host) {
    let until = host.now_ms().saturating_add(SEARCH_BACKOFF_MS);
    if let Err(error) = host.state_set(SEARCH_BACKOFF_KEY, &until.to_string()) {
        host.diagnostic("search.backoff", "StateWrite", &error.code);
    }
}
pub fn rpc(
    host: &impl Host,
    auth: &mut Auth,
    module: &str,
    method: &str,
    param: Value,
    authenticated: bool,
) -> Result<Value> {
    if authenticated {
        return auth.rpc(host, module, method, param);
    }
    let search = module == "music.search.SearchCgiService";
    if search {
        if let Some(until) = search_backoff_until(host) {
            let now = host.now_ms();
            if until > now {
                return Err(Error::new("rateLimited", "search.backoff").retry_after(until - now));
            }
        }
    }
    let mut body = anonymous(host, module, method, &param)?;
    let desktop = search && method == "DoSearchForQQMusicLite" && rate_limited_body(&body);
    if desktop {
        host.diagnostic("search.retry-desktop", "UpstreamRejected", "upstream-2001");
        body = anonymous(
            host,
            module,
            "DoSearchForQQMusicDesktop",
            &json!({"query":param["query"],"search_type":param["search_type"],"num_per_page":param["num_per_page"],"page_num":param["page_num"]}),
        )?;
    }
    if method == "get_song_detail_yqq"
        && body["code"] == 0
        && body["request"]["code"] == 500
        && text(&body["request"]["data"]["track_info"]["mid"]).is_empty()
    {
        return Err(Error::new("notFound", "track.detail-not-found"));
    }
    if body["code"] != 0 || body["request"]["code"] != 0 {
        let code = if body["request"]["code"].is_null() {
            &body["code"]
        } else {
            &body["request"]["code"]
        };
        let stage = code
            .as_i64()
            .filter(|n| n.unsigned_abs() <= 9_007_199_254_740_991)
            .map(|n| format!("rpc.upstream-{n}"))
            .unwrap_or_else(|| "rpc.upstream".into());
        let numeric = crate::model::safe_integer(code);
        let error = if matches!(numeric, Some(2001) | Some(104604)) {
            if numeric == Some(2001) && search {
                set_search_backoff(host);
            }
            Error::new("rateLimited", &stage).retry_after(SEARCH_BACKOFF_MS)
        } else {
            Error::new("sourceUnavailable", &stage)
        };
        return Err(error);
    }
    let mut data = body["request"]["data"].clone();
    if desktop {
        let keys = match param["search_type"].as_u64() {
            Some(0) => ("song", "item_song"),
            Some(1) => ("singer", "singer"),
            Some(2) => ("album", "item_album"),
            Some(3) => ("songlist", "item_songlist"),
            _ => return Err(Error::new("invalidData", "search.desktop-data")),
        };
        let entries = data["body"][keys.0]["list"]
            .as_array()
            .ok_or_else(|| Error::new("invalidData", "search.desktop-data"))?;
        let values: Vec<Value> = entries
            .iter()
            .map(|v| {
                let mut fields = v
                    .as_object()
                    .cloned()
                    .ok_or_else(|| Error::new("invalidData", "search.desktop-data"))?;
                fields.insert(
                    "albumMid".into(),
                    first(v, &["albumMID", "albumMid"]).clone(),
                );
                fields.insert("picurl".into(), first(v, &["imgurl", "picurl"]).clone());
                Ok(Value::Object(fields))
            })
            .collect::<Result<Vec<_>>>()?;
        data["body"] = json!({(keys.1):values});
    }
    Ok(data)
}
fn album(host: &impl Host, id: &str) -> Result<Value> {
    let url=format!("https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg?format=json&outCharset=utf-8&albummid={id}");
    let response = host.http(
        "GET",
        &url,
        vec![("Referer".into(), "https://y.qq.com/".into())],
        vec![],
        true,
        0,
    )?;
    if !(200..300).contains(&response.status) {
        return Err(Error::new("network", "catalog.validation"));
    }
    let value: Value = serde_json::from_slice(&response.body)
        .map_err(|_| Error::new("invalidData", "album.json"))?;
    if value["code"] != 0 || value["data"].is_null() {
        return Err(Error::new("notFound", "catalog.validation"));
    }
    Ok(value["data"].clone())
}
fn collections(
    host: &impl Host,
    auth: &mut Auth,
    session: &Value,
    filter: &str,
) -> Result<Vec<Value>> {
    let credential = &session["credential"];
    let uin = if text(&credential["str_musicid"]).is_empty() {
        text(&credential["musicid"])
    } else {
        text(&credential["str_musicid"])
    };
    let created = rpc(
        host,
        auth,
        "music.musicasset.PlaylistBaseRead",
        "GetPlaylistByUin",
        json!({"uin":uin}),
        true,
    )?;
    let mut owner = text(&credential["nick"]);
    if owner.is_empty() {
        owner = text(&account_record(&auth.profile(host)?, credential)?["displayName"]);
    }
    let owner_ref = account_record(&json!({}), credential)?["reference"].clone();
    let mut values: Vec<Value> = items(&created["v_playlist"])
        .into_iter()
        .filter(|v| number(first(v, &["dirId", "dirid"])) != Some(201.0))
        .map(|v| {
            let mut fields = v
                .as_object()
                .cloned()
                .ok_or_else(|| Error::new("invalidData", "library.playlist-data"))?;
            if text(&v["creatorName"]).is_empty() {
                fields.insert("creatorName".into(), json!(owner));
            }
            fields.insert("ownerAccount".into(), owner_ref.clone());
            Ok(Value::Object(fields))
        })
        .collect::<Result<Vec<_>>>()?;
    if filter == "created" {
        return Ok(values);
    }
    let encrypted = text(&credential["encryptUin"]);
    let mut favorites = Vec::new();
    if !encrypted.is_empty() {
        let mut offset = 0;
        while offset < 1000 {
            let data = rpc(
                host,
                auth,
                "music.musicasset.PlaylistFavRead",
                "CgiGetPlaylistFavInfo",
                json!({"uin":encrypted,"offset":offset,"size":100}),
                true,
            )?;
            let page = items(&data["v_list"]);
            let count = page.len();
            favorites.extend(page);
            offset += count;
            if count == 0 || !(data["hasmore"] == true || data["hasmore"] == 1) {
                break;
            }
        }
    }
    if filter == "collected" {
        return Ok(favorites);
    }
    values.extend(favorites);
    let mut seen = HashSet::new();
    Ok(values
        .into_iter()
        .filter(|v| {
            let id = text(first(v, &["tid", "dissid", "disstid"]));
            !id.is_empty() && seen.insert(id)
        })
        .collect())
}
fn song(host: &impl Host, auth: &mut Auth, id: &str) -> Result<Value> {
    let numeric = id.strip_prefix("id:");
    let number = if let Some(id) = numeric {
        Some(positive_id(&json!(id)).ok_or_else(|| Error::new("invalidData", "track.numeric-id"))?)
    } else {
        None
    };
    let data = rpc(
        host,
        auth,
        "music.pf_song_detail_svr",
        "get_song_detail_yqq",
        json!({"song_type":0,"song_mid":if numeric.is_some(){""}else{id},"song_id":number.map(|v|json!(v)).unwrap_or(json!(""))}),
        false,
    )?;
    let value = &data["track_info"];
    if value.is_null()
        || number
            .map(|n| positive_id(&value["id"]) != Some(n))
            .unwrap_or_else(|| value["mid"] != id)
    {
        return Err(Error::new("notFound", "track.detail-identity"));
    }
    Ok(value.clone())
}
pub fn read_track(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let id = check_reference(request, "track")?;
    let mut result = track(&song(host, auth, id)?, None)?;
    result["reference"] = request.clone();
    Ok(result)
}
fn tracks_response(
    host: &impl Host,
    auth: &mut Auth,
    values: &[Value],
    state: &Page,
    total: Option<f64>,
    description: Value,
) -> Result<Value> {
    let mut repaired: HashMap<u64, Option<Value>> = HashMap::new();
    let mut tracks = Vec::new();
    for value in values.iter().take(state.limit) {
        match track(value, None) {
            Ok(value) => tracks.push(value),
            Err(error) => {
                if error.stage != "track.mid" {
                    return Err(error);
                }
                let original = original_song(value);
                let Some(id) = positive_id(first(original, &["id", "songid"])) else {
                    return Err(error);
                };
                if let std::collections::hash_map::Entry::Vacant(entry) = repaired.entry(id) {
                    let result = song(host, auth, &format!("id:{}", entry.key()))
                        .and_then(|v| track(&v, None));
                    let result = match result {
                        Ok(v) => Some(v),
                        Err(e) if e.code == "notFound" || e.stage == "track.mid" => None,
                        Err(e) => return Err(e),
                    };
                    entry.insert(result);
                }
                tracks.push(match &repaired[&id] {
                    Some(v) => v.clone(),
                    None => track(original, Some("notFound"))?,
                });
            }
        }
    }
    if tracks.iter().any(|v| !v["unavailableReason"].is_null()) {
        host.diagnostic("track.mid-unavailable", "MissingMid", "notFound");
    }
    let mut data = page_result(tracks, state, total);
    data["total"] = total.map(json_number).unwrap_or(Value::Null);
    data["description"] = description;
    Ok(json!({"type":"tracks","data":data}))
}
struct Playlist {
    data: Value,
    tracks: Vec<Value>,
    total: Option<f64>,
    description: Value,
}
fn playlist(host: &impl Host, auth: &mut Auth, id: &str, state: &Page) -> Result<Playlist> {
    let session = auth.session(host)?;
    if id == "liked" {
        let data = auth.liked_songs(host, state.offset, state.limit)?;
        return Ok(Playlist {
            tracks: items(&data["songlist"]),
            total: total(&data["total_song_num"]),
            description: Value::Null,
            data: merge(&data, &json!({"disstid":id,"dissname":"我喜欢"})),
        });
    }
    let id_num = id
        .parse::<u64>()
        .ok()
        .filter(|n| *n <= 9_007_199_254_740_991);
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) || id_num.is_none() {
        return Err(Error::new("invalidData", "playlist.numeric-id"));
    }
    if let Some(session) = &session {
        let own = collections(host, auth, session, "created")?
            .into_iter()
            .find(|v| text(first(v, &["tid", "disstid", "dissid"])) == id);
        if let Some(own) = own {
            let data=auth.owned_playlist_songs(host,json!({"disstid":id_num,"dirid":json_number(number(first(&own,&["dirId","dirid"])).unwrap_or(0.0)),"offset":state.offset,"limit":state.limit}))?;
            return Ok(Playlist {
                tracks: items(&data["songlist"]),
                total: total(&data["total_song_num"]),
                description: data["desc"].clone(),
                data: merge(&own, &data),
            });
        }
    }
    let data = rpc(
        host,
        auth,
        "music.srfDissInfo.aiDissInfo",
        "uniform_get_Dissinfo",
        json!({"disstid":id_num,"userinfo":1,"tag":1,"orderlist":1,"song_begin":state.offset,"song_num":state.limit,"onlysonglist":0,"enc_host_uin":""}),
        session.is_some(),
    )?;
    if !data["code"].is_null() && data["code"] != 0 {
        return Err(Error::new("sourceUnavailable", "playlist.upstream-result"));
    }
    let mut tracks = items(&data["songlist"]);
    if tracks.len() > state.limit {
        tracks = tracks
            .into_iter()
            .skip(state.offset)
            .take(state.limit)
            .collect();
    }
    let total = number(&data["total_song_num"]);
    let data = merge(&data["dirinfo"], &data);
    let description = data["desc"].clone();
    Ok(Playlist {
        data,
        tracks,
        total,
        description,
    })
}
fn entities_response(
    values: &[Value],
    kind: &str,
    state: &Page,
    count: Option<f64>,
) -> Result<Value> {
    let items = values
        .iter()
        .take(state.limit)
        .map(|v| entity(v, kind))
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"type":"entities","data":page_result(items,state,count)}))
}

fn recommended_playlists(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let section = request["section"].as_str().unwrap_or("");
    if !matches!(section, "recommended" | "square") {
        return Err(Error::new("invalidData", "discovery.section"));
    }
    let category = request["category"].as_str().unwrap_or("").trim();
    let order = request["order"].as_str().unwrap_or("hot");
    if category.chars().count() > 64 || !matches!(order, "hot" | "new" | "") {
        return Err(Error::new("invalidData", "discovery.filter"));
    }
    let state = page_state(
        &request["page"],
        json!(["discovery", section, category, order]).to_string(),
    )?;
    if section == "recommended" {
        let authenticated = auth.session(host)?.is_some();
        let data = rpc(
            host,
            auth,
            "music.playlist.PlaylistSquare",
            "GetRecommendFeed",
            json!({"From": state.offset, "Size": state.limit}),
            authenticated,
        )?;
        let list = data["List"]
            .as_array()
            .ok_or_else(|| Error::new("invalidData", "discovery.recommended"))?;
        let values = list
            .iter()
            .filter_map(|entry| entry["Playlist"]["basic"].as_object().cloned())
            .map(Value::Object)
            .collect::<Vec<_>>();
        return entities_page(
            &values,
            "playlist",
            &state,
            None,
            Some(data["HasMore"] == true || list.len() >= state.limit),
        );
    }
    let categories = playlist_categories(host)?;
    let selected = if category.is_empty() || category == "全部" {
        10_000_000
    } else {
        categories
            .iter()
            .find(|item| item.name == category)
            .map(|item| item.id)
            .ok_or_else(|| Error::new("invalidData", "discovery.category"))?
    };
    let sort = if order == "new" { 2 } else { 3 };
    let end = state
        .offset
        .checked_add(state.limit.saturating_sub(1))
        .ok_or_else(|| Error::new("invalidData", "discovery.page"))?;
    let mut url = url::Url::parse("https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg")
        .map_err(|_| Error::new("invalidData", "discovery.url"))?;
    url.query_pairs_mut().extend_pairs([
        ("format", "json".to_owned()),
        ("outCharset", "utf-8".to_owned()),
        ("picmid", "1".to_owned()),
        ("categoryId", selected.to_string()),
        ("sortId", sort.to_string()),
        ("sin", state.offset.to_string()),
        ("ein", end.to_string()),
        ("g_tk", "5381".to_owned()),
        ("loginUin", "0".to_owned()),
        ("hostUin", "0".to_owned()),
        ("inCharset", "utf8".to_owned()),
        ("notice", "0".to_owned()),
        ("platform", "yqq.json".to_owned()),
        ("needNewCode", "0".to_owned()),
    ]);
    let value = cgi_json(host, url.as_str(), "discovery.square")?;
    let values = items(&value["data"]["list"]);
    let count = total(&value["data"]["sum"]);
    entities_page(&values, "playlist", &state, count, None)
}

fn radar_songs(host: &impl Host, auth: &mut Auth, page: u64) -> Result<(Vec<Value>, bool)> {
    let data = rpc(
        host,
        auth,
        "music.recommend.TrackRelationServer",
        "GetRadarSong",
        json!({"Page": page, "ReqType": 0, "FavSongs": [], "EntranceSongs": []}),
        true,
    )?;
    let entries = data["VecSongs"]
        .as_array()
        .ok_or_else(|| Error::new("invalidData", "discovery.radar"))?;
    let songs = entries
        .iter()
        .filter_map(|entry| entry["Track"].as_object().cloned())
        .map(Value::Object)
        .filter(|value| !text(&value["mid"]).is_empty())
        .collect::<Vec<_>>();
    if !entries.is_empty() && songs.is_empty() {
        return Err(Error::new("invalidData", "discovery.radar"));
    }
    Ok((songs, data["HasMore"] == true))
}

fn radar_entity(host: &impl Host, auth: &mut Auth) -> Result<Value> {
    let (songs, _) = radar_songs(host, auth, 1)?;
    let cover = songs
        .first()
        .map(|value| track(value, None))
        .transpose()?
        .map(|value| value["cover"].clone())
        .unwrap_or_else(empty_cover);
    Ok(json!({
        "reference": reference("playlist", "radar"),
        "name": "私人雷达",
        "cover": cover,
        "subtitle": "根据你的音乐口味",
        "trackCount": songs.len(),
        "creator": null,
        "liked": false,
        "playCount": null,
        "publishedAt": null,
        "artists": []
    }))
}

fn static_tracks_response(host: &impl Host, auth: &mut Auth, values: &[Value]) -> Result<Value> {
    let state = Page {
        offset: 0,
        limit: values.len().max(1),
        scope: String::new(),
    };
    tracks_response(
        host,
        auth,
        values,
        &state,
        Some(values.len() as f64),
        Value::Null,
    )
}

fn fm_state_key(credential: &Value) -> String {
    format!("fm-page:{}", session_music_id(credential))
}

fn next_fm_page(host: &impl Host, credential: &Value) -> Result<u64> {
    let key = fm_state_key(credential);
    match host.state_get(&key) {
        Ok(Some(value)) => Ok(value
            .parse::<u64>()
            .ok()
            .filter(|page| (1..=100).contains(page))
            .unwrap_or(1)),
        Ok(None) => Ok(1),
        Err(error) => {
            host.diagnostic("discovery.fm-page", "StateRead", &error.code);
            Ok(1)
        }
    }
}

fn store_fm_page(host: &impl Host, credential: &Value, page: u64, more: bool) {
    let next = if more && page < 100 { page + 1 } else { 1 };
    if let Err(error) = host.state_set(&fm_state_key(credential), &next.to_string()) {
        host.diagnostic("discovery.fm-page", "StateWrite", &error.code);
    }
}

fn recommended_tracks(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    match request["kind"].as_str().unwrap_or("") {
        "daily" => {
            let data = rpc(
                host,
                auth,
                "music.srfDissInfo.aiDissInfo",
                "uniform_get_Dissinfo",
                json!({"dirid": DAILY_DIR_ID, "optype": 3, "tag": 1, "userinfo": 0, "pic_dpi": 300}),
                true,
            )?;
            let values = items(&data["songlist"]);
            static_tracks_response(host, auth, &values)
        }
        "fm" => {
            let session = auth
                .session(host)?
                .ok_or_else(|| Error::new("unauthenticated", "discovery.fm-session"))?;
            let credential = session["credential"].clone();
            let page = next_fm_page(host, &credential)?;
            let (values, more) = radar_songs(host, auth, page)?;
            store_fm_page(host, &credential, page, more);
            static_tracks_response(host, auth, &values)
        }
        _ => Err(Error::new("invalidData", "discovery.tracks-kind")),
    }
}

fn song_write_identity(
    host: &impl Host,
    auth: &mut Auth,
    reference: &Value,
) -> Result<(u64, String)> {
    let id = check_reference(reference, "track")?;
    let detail = song(host, auth, id)?;
    let numeric =
        positive_id(&detail["id"]).ok_or_else(|| Error::new("invalidData", "write.song-id"))?;
    let mid = text(&detail["mid"]);
    if !alphanumeric(&mid) {
        return Err(Error::new("invalidData", "write.song-mid"));
    }
    if safe_integer(&detail["type"]).unwrap_or(0) != 0 {
        return Err(Error::new("unsupported", "write.song-type"));
    }
    Ok((numeric, mid))
}

fn write_result(data: &Value, stage: &str) -> Result<Value> {
    if safe_integer(&data["retCode"]) != Some(0) {
        return Err(Error::new("sourceUnavailable", stage));
    }
    data["result"]
        .as_object()
        .cloned()
        .map(Value::Object)
        .ok_or_else(|| Error::new("invalidData", stage))
}

fn write_impact(entities: Vec<Value>) -> Value {
    json!({
        "type": "write",
        "data": {
            "operations": [
                "favorites",
                "librarySummary",
                "libraryCollections",
                "tracks",
                "detail",
                "recommendedPlaylists",
                "recommendedTracks"
            ],
            "entities": entities
        }
    })
}

fn owned_playlists(host: &impl Host, auth: &mut Auth) -> Result<(String, Vec<Value>)> {
    let session = auth
        .session(host)?
        .ok_or_else(|| Error::new("unauthenticated", "playlist.session"))?;
    let credential = &session["credential"];
    let uin = session_music_id(credential);
    if uin.is_empty() {
        return Err(Error::new("invalidData", "playlist.account"));
    }
    let created = rpc(
        host,
        auth,
        "music.musicasset.PlaylistBaseRead",
        "GetPlaylistByUin",
        json!({"uin": uin}),
        true,
    )?;
    Ok((uin, items(&created["v_playlist"])))
}

fn owned_playlist_dir(host: &impl Host, auth: &mut Auth, playlist_id: &str) -> Result<(u64, u64)> {
    let tid = playlist_id
        .parse::<u64>()
        .ok()
        .filter(|value| (1..=9_007_199_254_740_991).contains(value))
        .ok_or_else(|| Error::new("invalidData", "playlist.id"))?;
    let (uin, playlists) = owned_playlists(host, auth)?;
    let matched = playlists
        .into_iter()
        .filter(|value| positive_id(first(value, &["tid", "dissid", "disstid"])) == Some(tid))
        .collect::<Vec<_>>();
    if matched.len() != 1 {
        return Err(Error::new("invalidData", "playlist.ownership"));
    }
    let entry = &matched[0];
    let dir = positive_id(first(entry, &["dirId", "dirid"]))
        .filter(|dir| *dir < FIRST_USER_DIR_ID)
        .ok_or_else(|| Error::new("invalidData", "playlist.ordinary-dir"))?;
    if safe_integer(&entry["dirType"]).is_some_and(|kind| kind != 0) {
        return Err(Error::new("invalidData", "playlist.dir-type"));
    }
    if !entry["uin"].is_null() && text(&entry["uin"]) != uin {
        return Err(Error::new("invalidData", "playlist.owner"));
    }
    Ok((dir, tid))
}

fn set_favorite(
    host: &impl Host,
    auth: &mut Auth,
    track_reference: &Value,
    liked: bool,
) -> Result<Value> {
    let (song_id, mid) = song_write_identity(host, auth, track_reference)?;
    let read = rpc(
        host,
        auth,
        "music.musicasset.SongFavRead",
        "IsSongFanByMid",
        json!({"v_songMid": [mid]}),
        true,
    )?;
    let before = read["m_fan"][&mid]
        .as_bool()
        .ok_or_else(|| Error::new("invalidData", "favorite.status"))?;
    if before != liked {
        let data = rpc(
            host,
            auth,
            "music.musicasset.PlaylistDetailWrite",
            if liked { "AddSonglist" } else { "DelSonglist" },
            json!({"dirId": LIKED_DIR_ID, "v_songInfo": [{"songId": song_id, "songType": 0}]}),
            true,
        )?;
        let result = write_result(&data, "favorite.write")?;
        let dir = positive_id(&result["dirId"]).unwrap_or(0);
        let tid = text(&result["tid"]);
        let accepted = (dir == LIKED_DIR_ID && positive_id(&result["tid"]).is_some())
            || (dir == 0 && (tid == "0" || tid.is_empty()));
        if !accepted {
            return Err(Error::new("invalidData", "favorite.write-result"));
        }
        let verified = rpc(
            host,
            auth,
            "music.musicasset.SongFavRead",
            "IsSongFanByMid",
            json!({"v_songMid": [mid]}),
            true,
        )?;
        if verified["m_fan"][&mid].as_bool() != Some(liked) {
            return Err(Error::new("sourceUnavailable", "favorite.verify"));
        }
    }
    Ok(write_impact(vec![track_reference.clone()]))
}

fn favorite_refs(host: &impl Host, auth: &mut Auth) -> Result<Value> {
    let mut offset = 0usize;
    let mut references = Vec::new();
    let mut seen = HashSet::new();
    for _ in 0..1_000 {
        let data = auth.liked_songs(host, offset, 100)?;
        let page = items(&data["songlist"]);
        let count = page.len();
        for value in page {
            let reference = match track(&value, None) {
                Ok(track) => track["reference"].clone(),
                Err(error) if error.stage == "track.mid" => {
                    let Some(id) = positive_id(first(&value, &["id", "songid"])) else {
                        return Err(error);
                    };
                    reference("track", &format!("id:{id}"))
                }
                Err(error) => return Err(error),
            };
            let id = text(&reference["id"]);
            if seen.insert(id) {
                references.push(reference);
                if references.len() == 100_000 {
                    return Ok(json!({"type": "favorites", "data": references}));
                }
            }
        }
        offset = offset.saturating_add(count);
        let total = number(&data["total_song_num"]).unwrap_or(count as f64);
        if count == 0 || (offset as f64) >= total {
            break;
        }
    }
    Ok(json!({"type": "favorites", "data": references}))
}

fn create_playlist(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let name = request["name"].as_str().unwrap_or("").trim();
    if name.is_empty() || name.chars().count() > 20 || name.chars().any(|value| value.is_control())
    {
        return Err(Error::new("invalidData", "playlist.name"));
    }
    let private = request["private"] == true;
    let data = rpc(
        host,
        auth,
        "music.musicasset.PlaylistBaseWrite",
        "AddPlaylist",
        json!({
            "dirName": name,
            "dirDesc": "",
            "dirPicUrl": "",
            "taglist": "",
            "dirShow": if private { 2 } else { 1 }
        }),
        true,
    )?;
    let result = write_result(&data, "playlist.create")?;
    if positive_id(&result["tid"]).is_none() {
        return Err(Error::new("invalidData", "playlist.created-tid"));
    }
    let tid = positive_id(&result["tid"]).unwrap();
    let dir = positive_id(&result["dirId"])
        .filter(|value| *value < FIRST_USER_DIR_ID)
        .ok_or_else(|| Error::new("invalidData", "playlist.created-dir"))?;
    let (_, playlists) = owned_playlists(host, auth)?;
    if !playlists.iter().any(|item| {
        positive_id(first(item, &["tid", "dissid", "disstid"])) == Some(tid)
            && positive_id(first(item, &["dirId", "dirid"])) == Some(dir)
    }) {
        return Err(Error::new("sourceUnavailable", "playlist.create-verify"));
    }
    Ok(write_impact(Vec::new()))
}

fn update_playlist(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let playlist = request["playlist"].clone();
    let id = check_reference(&playlist, "playlist")?;
    let name = request["name"].as_str().unwrap_or("").trim();
    let description = request["description"].as_str().unwrap_or("");
    if name.is_empty()
        || name.chars().count() > 20
        || name.chars().any(|value| value.is_control())
        || description.chars().count() > 1000
        || description
            .chars()
            .any(|value| value.is_control() && value != '\n')
    {
        return Err(Error::new("invalidData", "playlist.edit"));
    }
    let (dir, tid) = owned_playlist_dir(host, auth, id)?;
    let detail = rpc(
        host,
        auth,
        "music.srfDissInfo.aiDissInfo",
        "uniform_get_Dissinfo",
        json!({"dirid": dir, "optype": 3, "tag": 1, "userinfo": 0, "pic_dpi": 300}),
        true,
    )?;
    let info = &detail["dirinfo"];
    if positive_id(&info["dirid"]) != Some(dir)
        || !info["title"].is_string()
        || !info["desc"].is_string()
        || !info["picurl"].is_string()
    {
        return Err(Error::new("invalidData", "playlist.edit-read"));
    }
    let picurl2 = info["picurl2"].as_str().unwrap_or("");
    let dir_show = safe_integer(&info["dir_show"]).filter(|value| matches!(value, 1 | 2));
    let tags = info["tag"].as_array().filter(|values| values.len() <= 3);
    let (Some(dir_show), Some(tags)) = (dir_show, tags) else {
        return Err(Error::new("invalidData", "playlist.edit-read"));
    };
    if !picurl2.is_empty() {
        return Err(Error::new("unsupported", "playlist.second-cover"));
    }
    let before_picurl = info["picurl"].clone();
    let tags = tags
        .iter()
        .map(|tag| positive_id(&tag["id"]))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| Error::new("invalidData", "playlist.edit-read"))?
        .into_iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let data = rpc(
        host,
        auth,
        "music.musicasset.PlaylistBaseWrite",
        "EditPlaylist",
        json!({
            "dirId": dir,
            "mask": 95,
            "dirNewName": name,
            "dirNewDesc": description,
            "dirNewPicUrl": info["picurl"],
            "dirNewPicUrl2": "",
            "dirNewtaglist": tags,
            "dirShow": dir_show
        }),
        true,
    )?;
    let result = write_result(&data, "playlist.edit")?;
    if positive_id(&result["dirId"]) != Some(dir) || positive_id(&result["tid"]) != Some(tid) {
        return Err(Error::new("invalidData", "playlist.edit-result"));
    }
    let after = rpc(
        host,
        auth,
        "music.srfDissInfo.aiDissInfo",
        "uniform_get_Dissinfo",
        json!({"dirid": dir, "optype": 3, "tag": 1, "userinfo": 0, "pic_dpi": 300}),
        true,
    )?;
    let after = &after["dirinfo"];
    let after_tags = after["tag"]
        .as_array()
        .and_then(|tags| {
            tags.iter()
                .map(|tag| positive_id(&tag["id"]))
                .collect::<Option<Vec<_>>>()
        })
        .map(|tags| {
            tags.into_iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>()
                .join(",")
        });
    if positive_id(&after["dirid"]) != Some(dir)
        || text(&after["title"]) != name
        || text(&after["desc"]) != description
        || after["picurl"] != before_picurl
        || safe_integer(&after["dir_show"]) != Some(dir_show)
        || after_tags.as_deref() != Some(tags.as_str())
    {
        return Err(Error::new("sourceUnavailable", "playlist.edit-verify"));
    }
    Ok(write_impact(vec![playlist]))
}

fn delete_playlist(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let playlist = request["playlist"].clone();
    let id = check_reference(&playlist, "playlist")?;
    let (dir, tid) = owned_playlist_dir(host, auth, id)?;
    let data = rpc(
        host,
        auth,
        "music.musicasset.PlaylistBaseWrite",
        "DelPlaylist",
        json!({"dirId": dir}),
        true,
    )?;
    let result = write_result(&data, "playlist.delete")?;
    if positive_id(&result["dirId"]) != Some(dir) || positive_id(&result["tid"]) != Some(tid) {
        return Err(Error::new("invalidData", "playlist.delete-result"));
    }
    let (_, playlists) = owned_playlists(host, auth)?;
    if playlists.iter().any(|item| {
        positive_id(first(item, &["tid", "dissid", "disstid"])) == Some(tid)
            || positive_id(first(item, &["dirId", "dirid"])) == Some(dir)
    }) {
        return Err(Error::new("sourceUnavailable", "playlist.delete-verify"));
    }
    Ok(write_impact(vec![playlist]))
}

fn playlist_track(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let playlist = request["playlist"].clone();
    let track_reference = request["track"].clone();
    let add = request["add"] == true;
    let playlist_id = check_reference(&playlist, "playlist")?;
    if playlist_id == "liked" {
        return set_favorite(host, auth, &track_reference, add);
    }
    let (dir, tid) = owned_playlist_dir(host, auth, playlist_id)?;
    let (song_id, _) = song_write_identity(host, auth, &track_reference)?;
    let data = rpc(
        host,
        auth,
        "music.musicasset.PlaylistDetailWrite",
        if add { "AddSonglist" } else { "DelSonglist" },
        json!({"dirId": dir, "v_songInfo": [{"songId": song_id, "songType": 0}]}),
        true,
    )?;
    let result = write_result(&data, "playlist.track-write")?;
    let result_dir = positive_id(&result["dirId"]).unwrap_or(0);
    let result_tid = text(&result["tid"]);
    let accepted = (result_dir == dir && positive_id(&result["tid"]) == Some(tid))
        || (result_dir == 0 && (result_tid == "0" || result_tid.is_empty()));
    if !accepted {
        return Err(Error::new("invalidData", "playlist.track-write-result"));
    }
    Ok(write_impact(vec![playlist, track_reference]))
}

fn dislike_track(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let track_reference = request["track"].clone();
    let (song_id, _) = song_write_identity(host, auth, &track_reference)?;
    let data = rpc(
        host,
        auth,
        "music.feedback.FeedbackBlack",
        "AddDislike",
        json!({"Songs": [{"ID": song_id.to_string()}]}),
        true,
    )?;
    if safe_integer(&data["Retcode"]) != Some(0) {
        return Err(Error::new("sourceUnavailable", "discovery.dislike"));
    }
    Ok(write_impact(vec![track_reference]))
}
pub fn business(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let operation = request["operation"].as_str().unwrap_or("");
    let kind = request["kind"].as_str().unwrap_or("");
    if operation == "search" {
        let (search_type, key) = match kind {
            "track" => (0, "item_song"),
            "artist" => (1, "singer"),
            "album" => (2, "item_album"),
            "playlist" => (3, "item_songlist"),
            _ => return Err(Error::new("invalidData", "catalog.validation")),
        };
        let state = page_state(
            &request["page"],
            json!(["search", kind, request["keyword"]]).to_string(),
        )?;
        let search_id = search_id(host)?;
        let data = rpc(
            host,
            auth,
            "music.search.SearchCgiService",
            "DoSearchForQQMusicLite",
            json!({"search_id":search_id,"remoteplace":"search.android.keyboard","query":request["keyword"],"page_num":state.offset/state.limit+1,"num_per_page":state.limit,"search_type":search_type,"highlight":0,"nqc_flag":0,"page_id":1,"grp":1}),
            false,
        )?;
        let values = items(&data["body"][key]);
        let count = total(&data["meta"]["sum"]);
        return if kind == "track" {
            tracks_response(host, auth, &values, &state, count, Value::Null)
        } else {
            entities_response(&values, kind, &state, count)
        };
    }
    if operation == "recommendedPlaylists" {
        return recommended_playlists(host, auth, request);
    }
    if operation == "categories" {
        let categories = playlist_categories(host)?;
        return Ok(json!({
            "type": "categories",
            "data": categories
                .into_iter()
                .map(|item| json!({"name": item.name, "group": item.group}))
                .collect::<Vec<_>>()
        }));
    }
    if operation == "radar" {
        return Ok(json!({"type": "entity", "data": radar_entity(host, auth)?}));
    }
    if operation == "recommendedTracks" {
        return recommended_tracks(host, auth, request);
    }
    if operation == "trackInformation" {
        let v = read_track(host, auth, &request["track"])?;
        return Ok(
            json!({"type":"information","data":{"artists":v["artists"],"albumReference":v["albumReference"],"publishedAt":null}}),
        );
    }
    let entity_kind = request["entity"]["kind"].as_str().unwrap_or("");
    if operation == "tracks" && entity_kind == "playlist" {
        let id = check_reference(&request["entity"], "playlist")?;
        let state = page_state(&request["page"], json!(["playlist", id]).to_string())?;
        if id == "radar" {
            if state.offset != 0 {
                return Err(Error::new("invalidData", "playlist.radar-cursor"));
            }
            let (songs, _) = radar_songs(host, auth, 1)?;
            return static_tracks_response(host, auth, &songs);
        }
        let p = playlist(host, auth, id, &state)?;
        return tracks_response(host, auth, &p.tracks, &state, p.total, p.description);
    }
    if (operation == "detail" || operation == "tracks") && entity_kind == "album" {
        let id = check_reference(&request["entity"], "album")?;
        let data = album(host, id)?;
        if operation == "detail" {
            return Ok(
                json!({"type":"detail","data":{"item":entity(&data,"album")?,"description":data["desc"],"albumCount":null}}),
            );
        }
        let state = page_state(&request["page"], json!(["album", id]).to_string())?;
        let values = items(&data["list"]);
        let count = values.len();
        let values = values
            .into_iter()
            .skip(state.offset)
            .take(state.limit)
            .collect::<Vec<_>>();
        return tracks_response(host, auth, &values, &state, Some(count as f64), Value::Null);
    }
    if operation == "detail" && entity_kind == "artist"
        || operation == "artistTracks"
        || operation == "artistAlbums"
    {
        let r = if request["entity"].is_null() {
            &request["artist"]
        } else {
            &request["entity"]
        };
        let id = check_reference(r, "artist")?;
        let state = page_state(&request["page"], json!([operation, id]).to_string())?;
        if operation == "artistAlbums" {
            let data = rpc(
                host,
                auth,
                "music.musichallAlbum.AlbumListServer",
                "GetAlbumList",
                json!({"sort":5,"singermid":id,"begin":state.offset,"num":state.limit}),
                false,
            )?;
            return entities_response(
                &items(&data["albumList"]),
                "album",
                &state,
                total(&data["total"]),
            );
        }
        let data = rpc(
            host,
            auth,
            "music.web_singer_info_svr",
            "get_singer_detail_info",
            json!({"sort":5,"singermid":id,"sin":state.offset,"num":if operation=="detail"{1}else{state.limit}}),
            false,
        )?;
        if operation == "detail" {
            return Ok(
                json!({"type":"detail","data":{"item":entity(&merge(&data["singer_info"],&json!({"mid":id,"total_song":data["total_song"]})),"artist")?,"description":data["singer_brief"],"albumCount":data["total_album"]}}),
            );
        }
        return tracks_response(
            host,
            auth,
            &items(&data["songlist"]),
            &state,
            total(&data["total_song"]),
            Value::Null,
        );
    }
    if operation == "detail" && entity_kind == "playlist" {
        let id = check_reference(&request["entity"], "playlist")?;
        let state = page_state(&json!({"limit":1}), json!(["playlist", id]).to_string())?;
        if id == "radar" {
            let item = json!({
                "reference": reference("playlist", "radar"),
                "name": "私人雷达",
                "cover": empty_cover(),
                "subtitle": "根据你的音乐口味",
                "trackCount": 10,
                "creator": null,
                "liked": false,
                "playCount": null,
                "publishedAt": null,
                "artists": []
            });
            return Ok(json!({
                "type": "detail",
                "data": {"item": item, "description": null, "albumCount": null}
            }));
        }
        let p = playlist(host, auth, id, &state)?;
        return Ok(
            json!({"type":"detail","data":{"item":entity(&merge(&p.data,&json!({"disstid":id})),"playlist")?,"description":p.data["desc"],"albumCount":null}}),
        );
    }
    if operation == "librarySummary" {
        let session = auth
            .session(host)?
            .ok_or_else(|| Error::new("unauthenticated", "catalog.validation"))?;
        let profile = auth.profile(host)?;
        let state = Page {
            limit: 25,
            offset: 0,
            scope: String::new(),
        };
        let liked = auth.liked_songs(host, 0, 25).and_then(|data| {
            let response = tracks_response(
                host,
                auth,
                &items(&data["songlist"]),
                &state,
                total(&data["total_song_num"]),
                Value::Null,
            )?;
            let playlist = entity(
                &json!({"disstid":"liked","dissname":"我喜欢","songnum":data["total_song_num"]}),
                "playlist",
            )?;
            Ok((response["data"]["items"].clone(), playlist))
        });
        let (tracks, playlist, error) = match liked {
            Ok((t, p)) => (t, p, Value::Null),
            Err(_) => (
                json!([]),
                Value::Null,
                json!({"code":"sourceUnavailable","retryAfterMs":null}),
            ),
        };
        return Ok(
            json!({"type":"summary","data":{"account":account_record(&profile,&session["credential"] )?,"likedPlaylist":playlist,"likedTracks":tracks,"likedError":error}}),
        );
    }
    if operation == "favorites" {
        return favorite_refs(host, auth);
    }
    if operation == "favoritesPage" {
        let state = page_state(&request["page"], json!(["playlist", "liked"]).to_string())?;
        let p = playlist(host, auth, "liked", &state)?;
        let response = tracks_response(host, auth, &p.tracks, &state, p.total, p.description)?;
        let refs = items(&response["data"]["items"])
            .into_iter()
            .map(|v| v["reference"].clone())
            .collect::<Vec<_>>();
        return Ok(
            json!({"type":"favoritesPage","data":{"items":refs,"nextCursor":response["data"]["nextCursor"]}}),
        );
    }
    if operation == "libraryCollections" {
        let session = auth
            .session(host)?
            .ok_or_else(|| Error::new("unauthenticated", "catalog.validation"))?;
        let state = page_state(
            &request["page"],
            json!(["library", kind, request["filter"]]).to_string(),
        )?;
        if kind == "album" {
            let data = auth.user_albums(host, state.offset, state.limit)?;
            let values = if data["albumlist"].is_null() {
                items(&data["list"])
            } else {
                items(&data["albumlist"])
            };
            return entities_response(&values, "album", &state, total(&data["totalalbum"]));
        }
        if kind == "playlist" {
            let values = collections(
                host,
                auth,
                &session,
                request["filter"].as_str().unwrap_or(""),
            )?;
            let count = values.len();
            let selected = values
                .into_iter()
                .skip(state.offset)
                .take(state.limit)
                .collect::<Vec<_>>();
            return entities_response(&selected, "playlist", &state, Some(count as f64));
        }
        if kind == "artist" {
            let encrypted = text(&session["credential"]["encryptUin"]);
            if encrypted.is_empty() {
                return Err(Error::new("invalidData", "library.encrypted-uin"));
            }
            let data = rpc(
                host,
                auth,
                "music.concern.RelationList",
                "GetFollowSingerList",
                json!({
                    "HostUin": encrypted,
                    "MID": "",
                    "From": state.offset,
                    "Size": state.limit,
                    "FromPos": ""
                }),
                true,
            )?;
            let values = items(&data["List"])
                .into_iter()
                .filter_map(|item| {
                    let mid = text(&item["MID"]);
                    let name = text(&item["Name"]);
                    (!mid.is_empty() && !name.is_empty()).then(|| {
                        json!({
                            "mid": mid,
                            "name": name,
                            "desc": text(&item["Desc"])
                        })
                    })
                })
                .collect::<Vec<_>>();
            return entities_page(
                &values,
                "artist",
                &state,
                total(&data["Total"]),
                Some(data["HasMore"] == true),
            );
        }
    }
    if operation == "setFavorite" {
        return set_favorite(host, auth, &request["track"], request["liked"] == true);
    }
    if operation == "createPlaylist" {
        return create_playlist(host, auth, request);
    }
    if operation == "updatePlaylist" {
        return update_playlist(host, auth, request);
    }
    if operation == "deletePlaylist" {
        return delete_playlist(host, auth, request);
    }
    if operation == "playlistTrack" {
        return playlist_track(host, auth, request);
    }
    if operation == "dislike" {
        return dislike_track(host, auth, request);
    }
    Err(Error::new("unsupported", "catalog.validation"))
}

pub fn resolve_playback(host: &impl Host, auth: &mut Auth, request: &Value) -> Result<Value> {
    let identifier = check_reference(&request["track"], "track")?;
    if auth.session(host)?.is_none() {
        return Err(Error::new("unauthenticated", "catalog.validation"));
    }
    let value = song(host, auth, identifier)?;
    let mid = ["mid", "songmid"]
        .into_iter()
        .map(|k| text(&value[k]))
        .find(|s| !s.is_empty())
        .ok_or_else(|| Error::new("notFound", "playback.track-mid"))?;
    let order = ["hires", "lossless", "exhigh", "higher", "standard"];
    let preferred = request["preferredQuality"].as_str().unwrap_or("");
    let start = order
        .iter()
        .position(|q| *q == preferred)
        .ok_or_else(|| Error::new("invalidData", "catalog.validation"))?;
    let downgrade = request["allowDowngrade"] == true;
    if !downgrade && !["standard", "exhigh", "lossless"].contains(&preferred) {
        return Err(Error::new("unsupported", "catalog.validation"));
    }
    let mut rejected = Error::new("permissionDenied", "playback.file-size");
    for quality in order
        .iter()
        .skip(start)
        .take(if downgrade { order.len() } else { 1 })
    {
        let (prefix, extension, size_key) = match *quality {
            "standard" => ("M500", ".mp3", "size_128mp3"),
            "exhigh" => ("M800", ".mp3", "size_320mp3"),
            "lossless" => ("F000", ".flac", "size_flac"),
            _ => continue,
        };
        let Some(size) = positive_id(&value["file"][size_key]) else {
            continue;
        };
        let media = text(&value["file"]["media_mid"]);
        if !alphanumeric(&media) {
            return Err(Error::new("invalidData", "catalog.validation"));
        }
        let result = auth.playback(host, &mid, quality, &media)?;
        let url = playback_url(host, &result, &mid, prefix)?;
        let Some(url) = url else {
            rejected = Error::new("sourceUnavailable", "playback.url-missing");
            continue;
        };
        let parsed =
            url::Url::parse(&url).map_err(|_| Error::new("invalidData", "playback.url"))?;
        let filename = parsed.path().rsplit('/').next().unwrap_or("");
        if !filename.starts_with(prefix) || !filename.ends_with(extension) {
            rejected = Error::new("invalidData", "playback.filename");
            continue;
        }
        let response = host.http(
            "HEAD",
            &url,
            vec![("Accept-Encoding".into(), "identity".into())],
            vec![],
            true,
            0,
        )?;
        if response.status != 200 {
            rejected = Error::new(
                match response.status {
                    401 => "unauthenticated",
                    403 => "permissionDenied",
                    404 => "notFound",
                    429 => "rateLimited",
                    _ => "sourceUnavailable",
                },
                &format!("playback.http-{}", response.status),
            );
            continue;
        }
        let final_url = response.url;
        let final_parsed =
            url::Url::parse(&final_url).map_err(|_| Error::new("invalidData", "playback.url"))?;
        let final_filename = final_parsed.path().rsplit('/').next().unwrap_or("");
        if !final_filename.starts_with(prefix) || !final_filename.ends_with(extension) {
            rejected = Error::new("invalidData", "playback.filename");
            continue;
        }
        let actual = response
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.trim().parse::<u64>().ok());
        if actual != Some(size) {
            rejected = Error::new("invalidData", "playback.content-length");
            continue;
        }
        return Ok(
            json!({"metadata":{"actualQuality":quality,"extent":{"kind":"full"},"expiresAtMs":null},"url":final_url,"headers":[]}),
        );
    }
    Err(rejected)
}
fn playback_url(
    host: &impl Host,
    result: &Value,
    mid: &str,
    prefix: &str,
) -> Result<Option<String>> {
    if let Some(url) = result[mid]["url"].as_str().filter(|s| !s.is_empty()) {
        return Ok(Some(url.into()));
    }
    if result[mid].is_object() {
        return Ok(None);
    }
    let data = if !result["req_0"]["data"].is_null() {
        &result["req_0"]["data"]
    } else {
        result
    };
    let entries = items(&data["midurlinfo"]);
    let code = |v: &Value| {
        let valid = v.is_number()
            || v.as_str().is_some_and(|s| {
                let s = s.strip_prefix('-').unwrap_or(s);
                !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit())
            });
        if !valid {
            return "notProvided".into();
        }
        number(v)
            .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
            .map(|n| format!("upstream-{n:.0}"))
            .unwrap_or_else(|| "notProvided".into())
    };
    if entries.is_empty() {
        host.diagnostic(
            &format!("playback.vkey-entries.{prefix}"),
            "EntriesMissing",
            &code(if result["req_0"]["code"].is_null() {
                &result["code"]
            } else {
                &result["req_0"]["code"]
            }),
        );
    }
    for entry in entries.iter().take(8) {
        if text(&entry["purl"]).is_empty() {
            host.diagnostic(
                &format!("playback.vkey-empty.{prefix}"),
                "EmptyPurl",
                &code(&entry["result"]),
            );
        } else if text(&entry["songmid"]).trim() != mid {
            host.diagnostic(
                &format!("playback.vkey-identity.{prefix}"),
                "UnmatchedSong",
                &code(&entry["result"]),
            );
        }
    }
    let entry = entries
        .iter()
        .find(|v| text(&v["songmid"]).trim() == mid && !text(&v["purl"]).is_empty());
    let Some(entry) = entry else { return Ok(None) };
    let purl = text(&entry["purl"]);
    if purl.starts_with("https://") || purl.starts_with("http://") {
        return Ok(Some(purl));
    }
    let base = data["sip"]
        .as_array()
        .and_then(|v| v.first())
        .and_then(Value::as_str)
        .unwrap_or("");
    if base.is_empty() {
        return Ok(None);
    }
    Ok(Some(format!(
        "{}/{}",
        base.trim_end_matches('/'),
        purl.trim_start_matches('/')
    )))
}
