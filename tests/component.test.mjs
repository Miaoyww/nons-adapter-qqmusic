// Executes the Rust Component with controlled Host fixtures. Node is a test runner only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = process.env.NONS_ROOT
  ? resolve(process.env.NONS_ROOT)
  : resolve(project, '../../../Nons')
const tools = resolve(root, 'packages/wasm-crypto/node_modules/@bytecodealliance')
const output = resolve(root, '.local/qq-component-tests')
await mkdir(output, { recursive: true })
const result = spawnSync(
  process.execPath,
  [
    resolve(tools, 'jco/dist/jco.js'),
    'transpile',
    resolve(project, 'dist/adapter.component.wasm'),
    '-o',
    output,
    '--instantiation',
    'async'
  ],
  { encoding: 'utf8' }
)
assert.equal(result.status, 0, result.stderr)
const { instantiate } = await import(pathToFileURL(resolve(output, 'adapter.component.js')).href)
const { WASIShim } = await import(pathToFileURL(resolve(tools, 'preview2-shim/dist/common/instantiation.js')).href)
const png = Buffer.from('89504e470d0a1a0a00000000', 'hex')
const fixtureTrack = {
  mid: 'SongMID',
  id: 42,
  title: '测试曲目',
  interval: 123,
  singer: [{ name: '歌手', mid: 'ArtistMID' }],
  album: { mid: 'AlbumMID', name: '专辑' },
  file: {
    media_mid: 'AudioMID',
    size_128mp3: 4096,
    size_320mp3: 4096,
    size_flac: 4096
  }
}
function mqttPublish(type, payload = null) {
  const utf8 = (value) => {
    const bytes = Buffer.from(value)
    return Buffer.concat([Buffer.from([bytes.length >> 8, bytes.length & 255]), bytes])
  }
  const variable = (value) => {
    const bytes = []
    do {
      let b = value % 128
      value = Math.floor(value / 128)
      if (value) b |= 128
      bytes.push(b)
    } while (value)
    return Buffer.from(bytes)
  }
  const properties = Buffer.concat([Buffer.from([0x26]), utf8('type'), utf8(type)])
  const body = Buffer.concat([
    utf8('fixture-qr'),
    variable(properties.length),
    properties,
    payload === null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload))
  ])
  return Buffer.concat([Buffer.from([0x30]), variable(body.length), body])
}
function mqttRedirect(reference) {
  const variable = (value) => {
    const bytes = []
    do {
      let b = value % 128
      value = Math.floor(value / 128)
      if (value) b |= 128
      bytes.push(b)
    } while (value)
    return Buffer.from(bytes)
  }
  const bytes = Buffer.from(reference)
  const properties = Buffer.concat([Buffer.from([0x1c, bytes.length >> 8, bytes.length & 255]), bytes])
  const body = Buffer.concat([Buffer.from([0, 0x9c]), variable(properties.length), properties])
  return Buffer.concat([Buffer.from([0x20]), variable(body.length), body])
}
const mqttCredentials = () =>
  mqttPublish('cookies', {
    cookies: {
      qqmusic_uin: { value: '42' },
      qqmusic_key: { value: 'fixture-exchange-token' }
    }
  })
async function component({
  credential = null,
  rejectRefresh = false,
  searchRejections = 0,
  searchFailureCode = 2001,
  searchFailureLevel = 'root',
  rejectDesktopSearch = false,
  loginExchangeCode = 0,
  sharedStates = null,
  beforeSuback = [],
  afterSuback = [],
  wsRedirects = 0,
  wsReferences = [],
  resource = 'full',
  streamFinalUrl = null,
  playlistCover = 'https://y.gtimg.cn/playlist.jpg',
  flacSize = 4096,
  songDetail = fixtureTrack,
  playlistSongs = [fixtureTrack],
  httpRedirections = 0,
  httpRedirectLoop = false,
  redirectCrossOrigin = false,
  largeRedirectCookie = false,
  expiresIn = 180,
  createdPlaylists: initialCreatedPlaylists = [
    {
      tid: 123,
      dirName: 'Private playlist',
      dirId: 1,
      dirShow: 2,
      logo: 'https://y.gtimg.cn/private.jpg'
    }
  ],
  recommendedPlaylists = [
    {
      Playlist: {
        basic: {
          tid: 7001,
          title: 'Recommended playlist',
          cover: { default_url: 'https://y.gtimg.cn/recommended.jpg' },
          creator: { nick: 'Editor' },
          song_cnt: 12,
          play_cnt: 345
        }
      }
    }
  ],
  dailySongs = [fixtureTrack],
  radarSongs = [{ ...fixtureTrack, mid: 'RadarMID', title: 'Radar track' }]
} = {}) {
  const frames = [],
    requests = [],
    eventTimeouts = [],
    websocketTimeouts = [],
    socketUrls = [],
    states = sharedStates ?? new Map(),
    sockets = new Set(),
    diagnostics = []
  let subscribed = false,
    nextSocket = 1,
    wsReferencesLeft = [...wsReferences],
    wsRedirectsLeft = wsRedirects,
    httpRedirectionsLeft = httpRedirections,
    redirectCookie = largeRedirectCookie ? 'x'.repeat(70 * 1024) : '1',
    searchCalls = 0,
    confirmed = false,
    published = null,
    replaced = null,
    invalidated = false,
    favoriteLiked = new Map(),
    nextPlaylistDir = 50,
    nextPlaylistTid = 9001
  const createdPlaylists = initialCreatedPlaylists.map((item) => ({ ...item }))
  const transport = {
    httpRequest(request) {
      requests.push(request)
      assert.equal(typeof request.followRedirects, 'boolean')
      assert.ok(request.timeoutMs >= 0)
      // Reproduces the real Host rule that rejected automatic Request framing.
      if (
        request.headers.some((header) =>
          ['content-length', 'host', 'transfer-encoding'].includes(header.name.toLowerCase())
        )
      )
        throw 'framingDenied'
      const url = new URL(request.url)
      if (httpRedirectionsLeft > 0 && ['open.weixin.qq.com', 'redirect.example'].includes(url.hostname)) {
        const hop = Number(url.searchParams.get('redirect') ?? 0)
        const cookie = request.headers.find((header) => header.name.toLowerCase() === 'cookie')
        if (hop > 0 && !redirectCrossOrigin) assert.ok(cookie?.value.includes(`login_redirect=${redirectCookie}`))
        if (hop > 0 && redirectCrossOrigin) assert.equal(cookie, undefined, 'source cookies stay on their host')
        if (hop < httpRedirections) {
          httpRedirectionsLeft--
          const location = redirectCrossOrigin
            ? new URL('https://redirect.example/connect/qrconnect')
            : new URL(request.url)
          if (!httpRedirectLoop) location.searchParams.set('redirect', String(hop + 1))
          return {
            url: request.url,
            status: 302,
            headers: [
              { name: 'location', value: location.toString() },
              ...(hop === 0
                ? [
                    {
                      name: 'set-cookie',
                      value: `login_redirect=${redirectCookie}; Path=/`
                    }
                  ]
                : [])
            ],
            body: new Uint8Array()
          }
        }
      }
      if (url.hostname.endsWith('.stream.qqmusic.qq.com'))
        return {
          url: streamFinalUrl ?? request.url,
          status: resource === 'forbidden' ? 403 : 200,
          headers: [
            {
              name: 'content-length',
              value: resource === 'unknown' ? '3' : '4096'
            }
          ],
          body: new Uint8Array()
        }
      let body,
        status = 200
      if (url.hostname === 'api.tencentmusic.com')
        body = {
          code: 0,
          data: {
            code: 0,
            data: {
              q16: '1234567890123456',
              q36: '123456789012345678901234567890123456'
            }
          }
        }
      else if (url.hostname === 'open.weixin.qq.com' || url.hostname === 'redirect.example') {
        if (url.pathname.includes('/qrcode/') && httpRedirections > 0)
          assert.ok(
            request.headers.some(
              (header) =>
                header.name.toLowerCase() === 'cookie' && header.value.includes(`login_redirect=${redirectCookie}`)
            ),
            'the image request reuses the redirect cookie jar'
          )
        body = url.pathname.includes('/qrcode/') ? png : '<a href="?uuid=fakeUuid123">code</a>'
      } else if (url.hostname === 'lp.open.weixin.qq.com')
        body = confirmed
          ? "window.wx_errcode=405;window.wx_code='fixture-code';"
          : "window.wx_errcode=408;window.wx_code='';"
      else if (url.hostname === 'c.y.qq.com') {
        if (url.pathname.includes('fcg_get_diss_tag_conf.fcg'))
          body = {
            code: 0,
            subcode: 0,
            data: {
              categories: [
                {
                  categoryGroupName: '热门',
                  items: [{ categoryId: 10000000, categoryName: '全部' }]
                },
                {
                  categoryGroupName: '流派',
                  items: [{ categoryId: 6, categoryName: '流行' }]
                }
              ]
            }
          }
        else
          body = {
            code: 0,
            data: {
              sum: 1,
              list: [
                {
                  dissid: '8001',
                  dissname: 'Square playlist',
                  imgurl: 'https://y.gtimg.cn/square.jpg',
                  introduction: 'Square description',
                  listennum: 654,
                  creator: { name: 'Square editor' }
                }
              ]
            }
          }
      }
      else {
        const value = JSON.parse(new TextDecoder().decode(request.body))
        if (value.req_0) {
          const method = value.req_0.method
          const param = value.req_0.param || {}
          let specialized
          if (method === 'GetRecommendFeed') specialized = { List: recommendedPlaylists, HasMore: true }
          else if (method === 'uniform_get_Dissinfo' && param.dirid === 202)
            specialized = { songlist: dailySongs }
          else if (method === 'uniform_get_Dissinfo') {
            const playlist = createdPlaylists.find((item) => item.dirId === param.dirid)
            specialized = playlist
              ? {
                  dirinfo: {
                    dirid: playlist.dirId,
                    title: playlist.dirName,
                    desc: playlist.desc || '',
                    picurl: playlist.logo || '',
                    picurl2: '',
                    dir_show: playlist.dirShow || 2,
                    tag: []
                  }
                }
              : { dirinfo: { dissname: 'Public playlist' }, songlist: [], total_song_num: 0 }
          } else if (method === 'GetRadarSong')
            specialized = {
              VecSongs: radarSongs.map((track) => ({ Track: track })),
              HasMore: true
            }
          else if (method === 'IsSongFanByMid')
            specialized = {
              m_fan: Object.fromEntries(
                param.v_songMid.map((mid) => [mid, favoriteLiked.get(mid) ?? false])
              )
            }
          else if (method === 'AddSonglist' || method === 'DelSonglist') {
            if (param.dirId === 201)
              favoriteLiked.set(songDetail.mid, method === 'AddSonglist')
            const target = createdPlaylists.find((item) => item.dirId === param.dirId)
            specialized = {
              retCode: 0,
              result:
                param.dirId === 201
                  ? { dirId: 201, tid: 123 }
                  : { dirId: param.dirId, tid: target?.tid || 0 }
            }
          } else if (method === 'AddPlaylist') {
            const created = {
              tid: nextPlaylistTid++,
              dirName: param.dirName,
              dirId: nextPlaylistDir++,
              dirShow: param.dirShow || 1,
              desc: param.dirDesc || '',
              logo: ''
            }
            createdPlaylists.push(created)
            specialized = {
              retCode: 0,
              result: { tid: created.tid, dirId: created.dirId, dirName: created.dirName }
            }
          } else if (method === 'EditPlaylist') {
            const playlist = createdPlaylists.find((item) => item.dirId === param.dirId)
            if (playlist) {
              playlist.dirName = param.dirNewName
              playlist.desc = param.dirNewDesc
            }
            specialized = {
              retCode: 0,
              result: { tid: playlist?.tid || 0, dirId: param.dirId }
            }
          } else if (method === 'DelPlaylist') {
            const index = createdPlaylists.findIndex((item) => item.dirId === param.dirId)
            const removed = index >= 0 ? createdPlaylists.splice(index, 1)[0] : undefined
            specialized = {
              retCode: 0,
              result: { tid: removed?.tid || 0, dirId: param.dirId, updateTime: 0 }
            }
          } else if (method === 'GetFollowSingerList')
            specialized = {
              Total: 1,
              List: [{ MID: 'ArtistMID', Name: 'Followed artist', Desc: 'Artist bio' }],
              HasMore: false
            }
          else if (method === 'AddDislike') specialized = { Retcode: 0 }
          if (specialized !== undefined)
            body = {
              code: 0,
              req_0: {
                code: method === 'Login' ? (rejectRefresh ? 1000 : loginExchangeCode) : 0,
                data: specialized
              }
            }
          else
            body = {
            code: 0,
            req_0: {
              code: method === 'Login' ? (rejectRefresh ? 1000 : loginExchangeCode) : 0,
              data:
                method === 'UrlGetVkey'
                  ? {
                      sip: ['https://dl.stream.qqmusic.qq.com/'],
                      midurlinfo: [
                        {
                          songmid: 'SongMID',
                          result: resource === 'empty' ? 1000 : 0,
                          purl:
                            resource === 'empty'
                              ? ''
                              : resource === 'preview'
                                ? 'RS02SongMID.m4a'
                                : resource === 'encrypted'
                                  ? 'F0M0AudioMID.mflac'
                                  : resource === 'lower-quality'
                                    ? 'M500AudioMID.mp3'
                                    : resource === 'canonical-file'
                                      ? value.req_0.param.filename[0].replace('SongMIDAudioMID', 'AudioMID')
                                      : value.req_0.param.filename[0]
                        }
                      ]
                    }
                  : method === 'CgiGetDiss' && value.req_0.param.dirid === 201
                    ? {
                        songlist: playlistSongs.slice(
                          value.req_0.param.song_begin,
                          value.req_0.param.song_begin + value.req_0.param.song_num
                        ),
                        total_song_num: playlistSongs.length,
                        dirinfo: { dissname: '我喜欢' }
                      }
                    : method === 'GetPlaylistByUin'
                      ? {
                          v_playlist: createdPlaylists
                        }
                      : method === 'CgiGetDiss'
                        ? {
                            songlist: playlistSongs.slice(
                              value.req_0.param.song_begin,
                              value.req_0.param.song_begin + value.req_0.param.song_num
                            ),
                            total_song_num: playlistSongs.length,
                            desc: 'Private'
                          }
                        : method === 'Login'
                          ? {
                              musicid: 42,
                              str_musicid: '42',
                              musickey: 'fixture-sensitive-key',
                              encryptUin: 'fixture-encrypted-id',
                              nick: '测试账号'
                            }
                          : method === 'GetLoginUserInfo'
                            ? {
                                info: {
                                  nick: '测试账号',
                                  logo: 'https://avatar.example:9443/u/42.png?size=large'
                                }
                              }
                            : method === 'GetSession'
                              ? {
                                  session: {
                                    uid: 'bootstrap-user',
                                    sid: 'bootstrap-secret',
                                    vkey: 1
                                  }
                                }
                              : {
                                  qrcodeID: 'fixture-qr',
                                  qrcode: png.toString('base64'),
                                  expiresIn
                                }
            }
          }
        } else
          body = {
            code: 0,
            request: {
              code: value.request.method === 'get_song_detail_yqq' && songDetail === null ? 500 : 0,
              data:
                value.request.method === 'get_song_detail_yqq'
                  ? {
                      track_info: songDetail && {
                        ...songDetail,
                        id: value.request.param.song_id || songDetail.id,
                        file: { ...songDetail.file, size_flac: flacSize }
                      }
                    }
                  : value.request.method === 'CgiGetDiss' && value.request.param.dirid === 201
                    ? {
                        songlist: playlistSongs.slice(
                          value.request.param.song_begin,
                          value.request.param.song_begin + value.request.param.song_num
                        ),
                        total_song_num: playlistSongs.length,
                        dirinfo: { dissname: '我喜欢' }
                      }
                    : value.request.method === 'uniform_get_Dissinfo'
                      ? {
                          dirinfo: { dissname: 'Public playlist' },
                          songlist: playlistSongs.slice(
                            value.request.param.song_begin,
                            value.request.param.song_begin + value.request.param.song_num
                          ),
                          total_song_num: playlistSongs.length
                        }
                      : {
                          body: { item_song: [fixtureTrack] },
                          meta: { sum: 1 }
                        }
            }
          }
      }
      if (url.hostname === 'u.y.qq.com') {
        const sent = JSON.parse(new TextDecoder().decode(request.body))
        const kinds = ['song', 'singer', 'album', 'songlist']
        const values = [
          fixtureTrack,
          { singerMID: 'ArtistMID', singerName: 'Artist' },
          { albumMID: 'AlbumMID', albumName: 'Album' },
          { dissid: 123, dissname: 'Playlist', imgurl: playlistCover }
        ]
        if (sent.request?.method === 'DoSearchForQQMusicDesktop') {
          body = {
            code: 0,
            request: {
              code: 0,
              data: {
                body: {
                  [kinds[sent.request.param.search_type]]: {
                    list: [values[sent.request.param.search_type]]
                  }
                },
                meta: { sum: 100 }
              }
            }
          }
        }
        if (sent.request?.method === 'DoSearchForQQMusicLite') {
          const mobileKinds = ['item_song', 'singer', 'item_album', 'item_songlist']
          body = {
            code: 0,
            request: {
              code: 0,
              data: {
                body: {
                  [mobileKinds[sent.request.param.search_type]]: [
                    values[sent.request.param.search_type]
                  ]
                },
                meta: { sum: 100 }
              }
            }
          }
        }
        if (
          (sent.request?.method === 'DoSearchForQQMusicLite' ||
            (rejectDesktopSearch && sent.request?.method === 'DoSearchForQQMusicDesktop')) &&
          searchCalls++ < searchRejections
        )
          body =
            searchFailureLevel === 'root'
              ? { code: searchFailureCode }
              : { code: 0, request: { code: searchFailureCode } }
      }
      const bytes =
        body instanceof Uint8Array
          ? body
          : new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body))
      return {
        url: request.url,
        status,
        headers: [{ name: 'content-type', value: 'application/json' }],
        body: bytes
      }
    },
    websocketOpen(url, protocol, timeoutMs) {
      assert.equal(protocol, 'mqtt')
      assert.ok(timeoutMs > 0 && timeoutMs <= 180_000, 'connection uses the remaining QR protocol deadline')
      websocketTimeouts.push(timeoutMs)
      socketUrls.push(url)
      const socket = nextSocket++
      sockets.add(socket)
      return socket
    },
    websocketSend(socket, data) {
      if (data[0] >> 4 === 1) {
        if (wsReferencesLeft.length > 0 || wsRedirectsLeft > 0) {
          const reference = wsReferencesLeft.shift() ?? `node${nextSocket}`
          wsRedirectsLeft--
          frames.push({
            tag: 'binary',
            val: { socket, data: mqttRedirect(reference) }
          })
        } else {
          frames.push({
            tag: 'binary',
            val: { socket, data: new Uint8Array([0x20, 3, 0, 0, 0]) }
          })
        }
      }
      if (data[0] >> 4 === 8) {
        subscribed = true
        frames.push({
          tag: 'binary',
          val: {
            socket,
            data: Buffer.concat([...beforeSuback, Buffer.from([0x90, 4, 0, 1, 0, 0]), ...afterSuback])
          }
        })
      }
    },
    websocketClose(socket) {
      sockets.delete(socket)
    },
    nextEvent(timeoutMs) {
      eventTimeouts.push(timeoutMs)
      assert.ok(timeoutMs >= 0)
      return frames.shift()
    },
    credentialRead() {
      return credential ? new TextEncoder().encode(JSON.stringify(credential)) : new Uint8Array()
    },
    credentialReplace(data) {
      replaced = JSON.parse(new TextDecoder().decode(data))
    },
    credentialPublish(metadata, data) {
      const record = JSON.parse(metadata)
      assert.deepEqual(Object.keys(record.avatar).sort(), ['exlarge', 'large', 'normal', 'original', 'small'])
      assert.equal(record.avatar.original, 'https://avatar.example:9443/u/42.png?size=large')
      published = {
        record,
        credential: JSON.parse(new TextDecoder().decode(data))
      }
    },
    credentialInvalidate() {
      invalidated = true
    },
    stateGet(key) {
      return states.get(key)
    },
    stateSet(key, value) {
      states.set(key, value)
    }
  }
  const instance = await instantiate(async (path) => WebAssembly.compile(await readFile(resolve(output, path))), {
    ...new WASIShim().getImportObject(),
    'nons:host/transport': transport,
    'nons:plugin/host': {
      call(operation, args) {
        diagnostics.push(JSON.parse(args))
        return 'null'
      }
    }
  })
  instance.initialize()
  return {
    instance,
    requests,
    eventTimeouts,
    websocketTimeouts,
    socketUrls,
    states,
    sockets,
    subscribed: () => subscribed,
    published: () => published,
    replaced: () => replaced,
    invalidated: () => invalidated,
    event(value) {
      return JSON.parse(instance.call('runtime:event', JSON.stringify(value)))
    },
    diagnostics,
    confirm(method) {
      confirmed = true
      if (method !== 'qq') return
      const utf8 = (value) => {
        const bytes = Buffer.from(value)
        return Buffer.concat([Buffer.from([bytes.length >> 8, bytes.length & 255]), bytes])
      }
      const variable = (value) => {
        const bytes = []
        do {
          let b = value % 128
          value = Math.floor(value / 128)
          if (value) b |= 128
          bytes.push(b)
        } while (value)
        return Buffer.from(bytes)
      }
      const properties = Buffer.concat([Buffer.from([0x26]), utf8('type'), utf8('cookies')])
      const payload = Buffer.from(
        JSON.stringify({
          cookies: {
            qqmusic_uin: { value: '42' },
            qqmusic_key: { value: 'fixture-exchange-token' }
          }
        })
      )
      const body = Buffer.concat([utf8('fixture-qr'), variable(properties.length), properties, payload])
      frames.push({
        tag: 'binary',
        val: {
          socket: 1,
          data: Buffer.concat([Buffer.from([0x30]), variable(body.length), body])
        }
      })
    },
    start(method) {
      const preparation = JSON.parse(
        instance.call(
          'music.prepare-login',
          JSON.stringify({
            session: { source: 'qqmusic' },
            request: { operation: 'beginLogin', method }
          })
        )
      )
      assert.equal(preparation.status, 'ok', JSON.stringify(preparation))
      assert.equal(preparation.data, null)
      assert.equal(sockets.size, 0, 'preparation cannot create or expose a QR subscription')
      return JSON.parse(
        instance.call(
          'music.account',
          JSON.stringify({
            session: { source: 'qqmusic' },
            request: { operation: 'beginLogin', method }
          })
        )
      )
    },
    call(method, request, configuration) {
      const input = { session: { source: 'qqmusic' }, request }
      if (configuration !== undefined) input.configuration = configuration
      return JSON.parse(instance.call(method, JSON.stringify(input)))
    }
  }
}

function searchRequests(fixture) {
  return fixture.requests
    .map((request) => {
      let body
      try {
        body = JSON.parse(new TextDecoder().decode(request.body))
      } catch {
        return null
      }
      return body?.request?.module === 'music.search.SearchCgiService'
        ? { url: new URL(request.url), body }
        : null
    })
    .filter(Boolean)
}

test('WeChat login keeps Set-Cookie across more than three manual redirects', async () => {
  const fixture = await component({ httpRedirections: 5 })
  try {
    const begin = fixture.start('wechat')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    assert.equal(begin.data.data.image.startsWith('data:image/png;base64,'), true)
    assert.ok(fixture.requests.length >= 7)
    assert.ok(
      fixture.requests
        .filter((request) => new URL(request.url).searchParams.has('redirect'))
        .every((request) =>
          request.headers.some(
            (header) => header.name.toLowerCase() === 'cookie' && header.value.includes('login_redirect=1')
          )
        )
    )
    assert.ok(
      fixture.requests
        .filter((request) => new URL(request.url).searchParams.has('redirect'))
        .every((request) => request.followRedirects === false && request.timeoutMs > 0)
    )
  } finally {
    fixture.instance.shutdown()
  }
})

test('redirect cookies larger than 64KiB remain available', async () => {
  const fixture = await component({
    httpRedirections: 1,
    largeRedirectCookie: true
  })
  try {
    const begin = fixture.start('wechat')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    const redirected = fixture.requests.find((request) => new URL(request.url).searchParams.has('redirect'))
    assert.ok(redirected)
    const cookie = redirected.headers.find((header) => header.name.toLowerCase() === 'cookie')
    assert.ok(cookie.value.length > 64 * 1024)
  } finally {
    fixture.instance.shutdown()
  }
})

test('manual redirects do not send source cookies to another host', async () => {
  const fixture = await component({
    httpRedirections: 1,
    redirectCrossOrigin: true
  })
  try {
    const begin = fixture.start('wechat')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    const redirected = fixture.requests.find((request) => new URL(request.url).hostname === 'redirect.example')
    assert.ok(redirected)
    assert.ok(!redirected.headers.some((header) => header.name.toLowerCase() === 'cookie'))
    const image = fixture.requests.find((request) => new URL(request.url).pathname.includes('/qrcode/'))
    assert.ok(
      image.headers.some(
        (header) => header.name.toLowerCase() === 'cookie' && header.value.includes('login_redirect=1')
      )
    )
  } finally {
    fixture.instance.shutdown()
  }
})

test('manual HTTP redirects stop on a URL loop', async () => {
  const fixture = await component({ httpRedirections: 10, httpRedirectLoop: true })
  try {
    const begin = fixture.start('wechat')
    assert.equal(begin.status, 'error')
    assert.equal(begin.data.code, 'sourceUnavailable')
    assert.equal(fixture.requests.filter((request) => new URL(request.url).pathname === '/connect/qrconnect').length, 1)
    assert.ok(fixture.diagnostics.some((entry) => entry.stage === 'http.redirect-loop'))
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ handshakes retain the QR protocol expiry instead of fixed transport deadlines', async () => {
  const fixture = await component({ expiresIn: 1 })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    const create = fixture.requests.find((request) => {
      try {
        return new TextDecoder().decode(request.body).includes('CreateQRCode')
      } catch {
        return false
      }
    })
    assert.ok(create.timeoutMs > 0 && create.timeoutMs <= 180_000)
    assert.ok(fixture.websocketTimeouts.every((timeout) => timeout > 0 && timeout <= 1_000))
    assert.ok(fixture.eventTimeouts.every((timeout) => timeout > 0 && timeout <= 1_000))
    await new Promise((resolve) => setTimeout(resolve, 1_100))
    const expired = fixture.call('music.account', {
      operation: 'pollLogin',
      key: begin.data.data.key
    })
    assert.equal(expired.data.data.code, 800)
    assert.equal(fixture.sockets.size, 0)
  } finally {
    fixture.instance.shutdown()
  }
})

test('actual Component search leaves Content-Length to Host and keeps stable mid', async () => {
  const fixture = await component()
  try {
    const response = fixture.call('music.business', {
      operation: 'search',
      kind: 'track',
      keyword: '测试',
      page: { limit: 5, cursor: null }
    })
    assert.equal(response.status, 'ok', JSON.stringify(response))
    assert.equal(response.data.data.items[0].reference.id, 'SongMID')
    const detail = fixture.call('music.read-track', response.data.data.items[0].reference)
    assert.equal(detail.status, 'ok')
    assert.equal(fixture.requests.length, 4)
    const search = fixture.requests.find((request) => new URL(request.url).pathname.endsWith('/musics.fcg'))
    assert.ok(search)
    assert.ok(new URL(search.url).searchParams.get('sign').startsWith('zzc'))
    assert.ok(
      search.headers.some(
        (header) =>
          header.name.toLowerCase() === 'user-agent' &&
          header.value.startsWith('QQMusic 14090008(android 10)')
      )
    )
    const searchBody = JSON.parse(new TextDecoder().decode(search.body))
    assert.equal(searchBody.comm.QIMEI, '1234567890123456')
    assert.equal(searchBody.comm.tmeAppID, 'qqmusiclight')
    assert.notEqual(searchBody.comm.uid, '0')
    for (const request of fixture.requests) {
      assert.equal(request.method, 'POST')
      assert.equal(request.followRedirects, true)
      assert.equal(request.timeoutMs, 0)
      assert.ok(request.body.length > 0)
      assert.ok(request.headers.some((header) => header.name.toLowerCase() === 'content-type'))
    }
  } catch (error) {
    try {
      fixture.instance.shutdown()
    } catch {}
    throw error
  }
  fixture.instance.shutdown()
})

test('business replies larger than the old 64KiB transport limit', async () => {
  const title = '长'.repeat(40_000)
  const playlistSongs = Array.from({ length: 25 }, (_, index) => ({
    ...fixtureTrack,
    mid: `Long${index}`,
    title,
    album: { ...fixtureTrack.album, name: title },
    singer: [{ name: title, mid: `Artist${index}` }]
  }))
  const fixture = await component({ playlistSongs })
  try {
    const raw = fixture.instance.call(
      'music.business',
      JSON.stringify({
        session: { source: 'qqmusic' },
        request: {
          operation: 'tracks',
          entity: { source: 'qqmusic', kind: 'playlist', id: '123' },
          page: { cursor: null, limit: 25 }
        }
      })
    )
    const result = JSON.parse(raw)
    assert.equal(result.status, 'ok', raw.slice(0, 200))
    assert.ok(raw.length > 64 * 1024)
    assert.equal(result.data.data.items.length, 25)
  } finally {
    fixture.instance.shutdown()
  }
})

test('business arguments larger than the old 64KiB transport limit', async () => {
  const fixture = await component()
  try {
    const args = JSON.stringify({
      session: { source: 'qqmusic' },
      request: {
        operation: 'search',
        kind: 'track',
        keyword: '测'.repeat(1024 * 1024),
        page: { limit: 5, cursor: null }
      }
    })
    assert.ok(args.length > 64 * 1024)
    const result = JSON.parse(fixture.instance.call('music.business', args))
    assert.equal(result.status, 'ok', JSON.stringify(result))
  } finally {
    fixture.instance.shutdown()
  }
})

test('independent component instances accept more than the old concurrency budget', async () => {
  const fixtures = await Promise.all(Array.from({ length: 40 }, () => component()))
  try {
    const responses = await Promise.all(
      fixtures.map((fixture) =>
        Promise.resolve(
          fixture.call('music.business', {
            operation: 'search',
            kind: 'track',
            keyword: '并发',
            page: { limit: 5, cursor: null }
          })
        )
      )
    )
    for (const response of responses) {
      assert.equal(response.status, 'ok', JSON.stringify(response))
      assert.equal(response.data.data.items[0].reference.id, 'SongMID')
    }
  } finally {
    await Promise.all(fixtures.map((fixture) => fixture.instance.shutdown()))
  }
})

test('playlist covers keep private IP, port and URL credentials', async () => {
  const cover = 'http://user:secret@127.0.0.1:8080/cover.jpg?size=large'
  const fixture = await component({
    searchRejections: 1,
    playlistCover: cover
  })
  try {
    const response = fixture.call('music.business', {
      operation: 'search',
      kind: 'playlist',
      keyword: '测试',
      page: { limit: 5, cursor: null }
    })
    assert.equal(response.status, 'ok', JSON.stringify(response))
    assert.equal(response.data.data.items[0].cover.reference, `url:${cover}`)
    const resolved = fixture.call('music.resolve-cover', {
      reference: response.data.data.items[0].cover.reference,
      size: 'normal'
    })
    assert.equal(resolved.status, 'ok', JSON.stringify(resolved))
    assert.equal(resolved.data.url, cover)
    assert.deepEqual(resolved.data.headers, [])
  } finally {
    fixture.instance.shutdown()
  }
})

for (const searchFailureLevel of ['root', 'request'])
  test(`actual Component first search recovers upstream 2001 at ${searchFailureLevel} without waiting or reloading`, async () => {
    const fixture = await component({
      searchRejections: 1,
      searchFailureLevel
    })
    try {
      const request = {
        operation: 'search',
        kind: 'track',
        keyword: '测试',
        page: { limit: 5, cursor: null }
      }
      const response = fixture.call('music.business', request)
      assert.equal(response.status, 'ok', JSON.stringify(response))
      assert.equal(response.data.data.items[0].reference.id, 'SongMID')
      const calls = searchRequests(fixture)
      assert.equal(calls.length, 2)
      const [{ body: first }, { body: retry }] = calls
      assert.ok(first.comm)
      assert.ok(first.comm.QIMEI)
      assert.equal(first.request.method, 'DoSearchForQQMusicLite')
      assert.ok(retry.comm)
      assert.equal(retry.request.method, 'DoSearchForQQMusicDesktop')
      assert.ok(
        calls.every(({ url }) => url.pathname.endsWith('/musics.fcg') && url.searchParams.get('sign').startsWith('zzc'))
      )
      for (const key of ['query', 'search_type', 'num_per_page', 'page_num'])
        assert.equal(retry.request.param[key], first.request.param[key])
      assert.ok(
        fixture.diagnostics.some((value) => value.stage === 'search.retry-desktop' && value.code === 'upstream-2001')
      )
    } finally {
      fixture.instance.shutdown()
    }
  })

for (const [kind, expected] of [
  ['track', 'SongMID'],
  ['artist', 'ArtistMID'],
  ['album', 'AlbumMID'],
  ['playlist', '123']
])
  test(`actual Component recovers rejected Lite ${kind} search through Desktop while preserving its page`, async () => {
    const fixture = await component({ searchRejections: 2 })
    try {
      const scope = JSON.stringify(['search', kind, '烂泥'])
      const response = fixture.call('music.business', {
        operation: 'search',
        kind,
        keyword: '烂泥',
        page: {
          limit: 5,
          cursor: JSON.stringify({ scope, limit: 5, offset: 5 })
        }
      })
      assert.equal(response.status, 'ok', JSON.stringify(response))
      assert.equal(response.data.data.items[0].reference.id, expected)
      assert.equal(response.data.data.items[0].reference.source, 'qqmusic')
      assert.equal(JSON.parse(response.data.data.nextCursor).offset, 6)
      const calls = searchRequests(fixture)
      assert.equal(calls.length, 2)
      const retry = calls[1].body
      assert.equal(retry.request.method, 'DoSearchForQQMusicDesktop')
      assert.equal(retry.request.param.page_num, 2)
      assert.equal(retry.request.param.num_per_page, 5)
    } finally {
      fixture.instance.shutdown()
    }
  })

for (const [searchFailureCode, attempts] of [
  [2001, 2],
  [500, 1]
])
  test(`actual Component bounds search retries and preserves upstream ${searchFailureCode} failure`, async () => {
    const fixture = await component({
      searchRejections: 3,
      searchFailureCode,
      rejectDesktopSearch: true
    })
    try {
      const response = fixture.call('music.business', {
        operation: 'search',
        kind: 'track',
        keyword: '测试',
        page: { limit: 5, cursor: null }
      })
      assert.equal(response.status, 'error')
      assert.equal(
        response.data.code,
        searchFailureCode === 2001 ? 'rateLimited' : 'sourceUnavailable'
      )
      assert.equal(searchRequests(fixture).length, attempts)
      assert.equal(fixture.diagnostics.at(-1).stage, `rpc.upstream-${searchFailureCode}`)
      if (searchFailureCode === 2001) {
        assert.ok(response.data.retryAfterMs > 0)
        const blocked = fixture.call('music.business', {
          operation: 'search',
          kind: 'track',
          keyword: '测试',
          page: { limit: 5, cursor: null }
        })
        assert.equal(blocked.status, 'error')
        assert.equal(blocked.data.code, 'rateLimited')
        assert.ok(blocked.data.retryAfterMs > 0)
        assert.equal(searchRequests(fixture).length, attempts)
      }
    } finally {
      fixture.instance.shutdown()
    }
  })

test('QQ consumes a PUBLISH coalesced after SUBACK without waiting for another frame', async () => {
  const fixture = await component({ afterSuback: [mqttPublish('scanned')] })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok')
    fixture.eventTimeouts.length = 0
    const progress = fixture.call('music.account', {
      operation: 'pollLogin',
      key: begin.data.data.key
    })
    assert.equal(progress.status, 'ok')
    assert.equal(progress.data.data.code, 802)
    assert.ok(
      fixture.eventTimeouts.every((timeout) => timeout > 0 && timeout <= 1000),
      'poll waits pass the remaining call budget to the Host'
    )
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ follows every bounded WebSocket broker handshake redirect on the same endpoint', async () => {
  const fixture = await component({ wsRedirects: 3 })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    assert.equal(fixture.subscribed(), true)
    assert.deepEqual(fixture.socketUrls, [
      'wss://mu.y.qq.com/ws/handshake',
      'wss://mu.y.qq.com/ws/handshake/node2',
      'wss://mu.y.qq.com/ws/handshake/node2/node3',
      'wss://mu.y.qq.com/ws/handshake/node2/node3/node4'
    ])
    assert.deepEqual([...fixture.sockets], [4])
  } finally {
    fixture.instance.shutdown()
  }
})

for (const [name, reference] of [
  ['absolute path', '/node'],
  ['query', 'node?broker=1'],
  ['backslash', 'node\\broker']
])
  test(`QQ rejects a WebSocket broker reference with an ${name}`, async () => {
    const fixture = await component({ wsReferences: [reference] })
    try {
      const begin = fixture.start('qq')
      assert.equal(begin.status, 'error')
      assert.ok(
        fixture.diagnostics.some((entry) => entry.stage === 'mqtt.redirect-reference'),
        JSON.stringify(fixture.diagnostics)
      )
      assert.equal(fixture.socketUrls.length, 1)
      assert.equal(fixture.sockets.size, 0)
    } finally {
      fixture.instance.shutdown()
    }
  })

test('QQ accepts a WebSocket broker reference larger than the old detector cap', async () => {
  const reference = 'r'.repeat(2048)
  const fixture = await component({ wsReferences: [reference] })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    assert.equal(fixture.socketUrls.at(-1), `wss://mu.y.qq.com/ws/handshake/${reference}`)
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ bounds WebSocket broker handshake redirects', async () => {
  const fixture = await component({ wsRedirects: 4 })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'error')
    assert.equal(begin.data.code, 'sourceUnavailable')
    assert.equal(fixture.socketUrls.length, 4)
    assert.ok(
      fixture.diagnostics.some((entry) => entry.stage === 'mqtt.redirect-limit'),
      JSON.stringify(fixture.diagnostics)
    )
    assert.equal(fixture.sockets.size, 0)
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ accepts a WebSocket publish larger than the old 64KiB buffer', async () => {
  const fixture = await component({
    afterSuback: [mqttPublish('waiting', { padding: 'x'.repeat(1024 * 1024) })]
  })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ terminal confirmation ignores a later timeout queued before SUBACK', async () => {
  const fixture = await component({
    beforeSuback: [mqttCredentials(), mqttPublish('timeout')]
  })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok')
    const progress = fixture.call('music.account', {
      operation: 'pollLogin',
      key: begin.data.data.key
    })
    assert.equal(progress.status, 'ok')
    assert.equal(progress.data.data.code, 803)
    assert.equal(fixture.published().record.reference.id, '42')
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ reconstructs a confirmation split across WebSocket frames', async () => {
  const fixture = await component()
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok')
    const packet = mqttCredentials()
    for (const bytes of [packet.subarray(0, 1), packet.subarray(1, 4)]) {
      assert.equal(
        fixture.event({
          kind: 'binary',
          socket: 1,
          data: bytes.toString('base64')
        }).status,
        'ok'
      )
    }
    const waiting = fixture.call('music.account', {
      operation: 'pollLogin',
      key: begin.data.data.key
    })
    assert.equal(waiting.data.data.code, 801)
    assert.equal(fixture.published(), null)
    assert.equal(
      fixture.event({
        kind: 'binary',
        socket: 1,
        data: packet.subarray(4).toString('base64')
      }).status,
      'ok'
    )
    const progress = fixture.call('music.account', {
      operation: 'pollLogin',
      key: begin.data.data.key
    })
    assert.equal(progress.data.data.code, 803)
    assert.equal(fixture.published().record.reference.id, '42')
    assert.equal(fixture.sockets.size, 0)
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ queues more than 32 publishes before SUBACK without terminating login', async () => {
  const fixture = await component({
    beforeSuback: Array.from({ length: 40 }, () => mqttPublish('waiting'))
  })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    assert.equal(fixture.subscribed(), true)
    assert.equal(fixture.sockets.size, 1)
    assert.equal(fixture.published(), null)
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ accepts a coalesced MQTT packet batch larger than the poll quantum', async () => {
  const fixture = await component()
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok')
    const batch = Buffer.from(Array.from({ length: 33 }, () => [0xd0, 0]).flat())
    const event = fixture.event({
      kind: 'binary',
      socket: 1,
      data: batch.toString('base64')
    })
    assert.equal(event.status, 'ok')
    const progress = fixture.call('music.account', {
      operation: 'pollLogin',
      key: begin.data.data.key
    })
    assert.equal(progress.data.data.code, 801)
    assert.equal(fixture.sockets.size, 1)
    assert.equal(fixture.published(), null)
    assert.ok(!fixture.diagnostics.some((entry) => entry.code === 'rateLimited'))
  } finally {
    fixture.instance.shutdown()
  }
})

for (const method of ['qq', 'wechat'])
  test(`actual Component ${method} QR bootstrap uses Rust crypto and excludes session keys from device state`, async () => {
    const fixture = await component()
    try {
      const response = fixture.start(method)
      assert.equal(response.status, 'ok', JSON.stringify(response))
      assert.equal(response.data.type, 'challenge')
      assert.ok(response.data.data.image.startsWith('data:image/png;base64,'))
      if (method === 'qq') assert.equal(fixture.subscribed(), true, 'QR cannot be shown before MQTT SUBACK')
      if (method === 'qq')
        assert.ok(
          fixture.eventTimeouts.every((timeout) => timeout > 0),
          'MQTT handshakes retain the QR protocol deadline'
        )
      const device = fixture.states.get('device')
      assert.ok(device)
      assert.ok(!device.includes('bootstrap-secret'))
      assert.ok(!device.includes('sessionSid'))
    } catch (error) {
      try {
        fixture.instance.shutdown()
      } catch {}
      throw error
    }
    fixture.instance.shutdown()
    assert.equal(fixture.sockets.size, 0)
  })

for (const method of ['qq', 'wechat'])
  test(`actual Component ${method} confirmation publishes uniform account artwork and opaque credentials`, async () => {
    const fixture = await component()
    try {
      const begin = fixture.start(method)
      assert.equal(begin.status, 'ok')
      fixture.confirm(method)
      let response
      for (let i = 0; i < 5; i++) {
        response = fixture.call('music.account', {
          operation: 'pollLogin',
          key: begin.data.data.key
        })
        assert.equal(response.status, 'ok', JSON.stringify(response))
        if (response.data.data.code === 803) break
      }
      assert.equal(response.data.data.code, 803, JSON.stringify(fixture.diagnostics))
      const result = fixture.published()
      assert.equal(result.record.reference.id, '42')
      assert.equal(result.credential.credential.musickey, 'fixture-sensitive-key')
      assert.ok(!JSON.stringify(response).includes('fixture-sensitive-key'))
      assert.ok(!JSON.stringify(result.record).includes('fixture-sensitive-key'))
    } finally {
      fixture.instance.shutdown()
    }
    assert.equal(fixture.sockets.size, 0)
  })

async function credentialFixture() {
  const fixture = await component()
  try {
    const begin = fixture.start('qq')
    fixture.confirm('qq')
    for (let i = 0; i < 5 && !fixture.published(); i++)
      fixture.call('music.account', {
        operation: 'pollLogin',
        key: begin.data.data.key
      })
    assert.ok(fixture.published())
    return fixture.published().credential
  } finally {
    fixture.instance.shutdown()
  }
}
test('expired credentials refresh through Host and never publish the old result', async () => {
  const credential = await credentialFixture()
  credential.expiresAt = 1
  for (const rejected of [false, true]) {
    const fixture = await component({ credential, rejectRefresh: rejected })
    try {
      const result = fixture.call('music.account', { operation: 'profile' })
      assert.equal(result.status, 'error')
      assert.equal(result.data.code, rejected ? 'unauthenticated' : 'staleContext')
      assert.equal(fixture.invalidated(), rejected)
      assert.equal(!!fixture.replaced(), !rejected)
    } finally {
      fixture.instance.shutdown()
    }
  }
})
test('private owned playlists use authenticated read and keep uniform artwork', async () => {
  const fixture = await component({ credential: await credentialFixture() })
  try {
    const page = { cursor: null, limit: 5 }
    const lists = fixture.call('music.business', {
      operation: 'libraryCollections',
      kind: 'playlist',
      filter: 'created',
      page
    })
    assert.equal(lists.status, 'ok', JSON.stringify(lists))
    assert.equal(lists.data.data.items[0].reference.id, '123')
    assert.equal(lists.data.data.items[0].name, 'Private playlist')
    assert.deepEqual(
      lists.data.data.items[0].creator,
      fixture.call('music.account', { operation: 'profile' }).data.data.reference
    )
    assert.equal(lists.data.data.items[0].subtitle, '测试账号')
    assert.equal(
      lists.data.data.items[0].cover.reference,
      'url:https://y.gtimg.cn/private.jpg'
    )
    const songs = fixture.call('music.business', {
      operation: 'tracks',
      entity: { source: 'qqmusic', kind: 'playlist', id: '123' },
      page
    })
    assert.equal(songs.status, 'ok', JSON.stringify(songs))
    assert.equal(songs.data.data.items[0].reference.id, 'SongMID')
    assert.deepEqual(songs.data.data.items[0].lyricIdentifiers, [
      { kind: 'song-mid', id: 'SongMID' },
      { kind: 'song-id', id: '42' }
    ])
    const request = fixture.requests
      .map((r) => {
        try {
          return JSON.parse(new TextDecoder().decode(r.body))
        } catch {
          return null
        }
      })
      .find((r) => r?.req_0?.method === 'CgiGetDiss')
    assert.equal(request.req_0.param.enc_host_uin, 'fixture-encrypted-id')
  } finally {
    fixture.instance.shutdown()
  }
})

test('playlist metadata is independent of malformed songs and track diagnostics reveal fields without their values', async () => {
  const fixture = await component({
    credential: await credentialFixture(),
    playlistSongs: [{ broken: true, title: 'PRIVATE_METADATA' }]
  })
  try {
    const entity = { source: 'qqmusic', kind: 'playlist', id: '123' }
    const detail = fixture.call('music.business', {
      operation: 'detail',
      entity
    })
    assert.equal(detail.status, 'ok')
    assert.equal(detail.data.data.item.name, 'Private playlist')
    const tracks = fixture.call('music.business', {
      operation: 'tracks',
      entity,
      page: { cursor: null, limit: 5 }
    })
    assert.equal(tracks.status, 'error')
    assert.equal(tracks.data.code, 'invalidData')
    assert.ok(fixture.diagnostics.some((entry) => entry.stage === 'track.mid' && entry.class.includes('broken.title')))
    assert.ok(!JSON.stringify(fixture.diagnostics).includes('PRIVATE_METADATA'))
  } finally {
    fixture.instance.shutdown()
  }
})

test('playlist repairs missing MID by numeric song ID and retains unavailable songs in place', async () => {
  const credential = await credentialFixture()
  for (const songDetail of [fixtureTrack, null]) {
    const fixture = await component({
      credential,
      songDetail,
      playlistSongs: [fixtureTrack, { ...fixtureTrack, id: 99, mid: '', title: '下架曲目' }, fixtureTrack]
    })
    try {
      const result = fixture.call('music.business', {
        operation: 'tracks',
        entity: { source: 'qqmusic', kind: 'playlist', id: '123' },
        page: { cursor: null, limit: 5 }
      })
      assert.equal(result.status, 'ok', JSON.stringify(result))
      const items = result.data.data.items
      assert.equal(items.length, 3)
      assert.equal(items[0].reference.id, 'SongMID')
      assert.equal(items[2].reference.id, 'SongMID')
      assert.equal(items[1].reference.id, songDetail ? 'SongMID' : 'id:99')
      if (!songDetail) {
        assert.equal(items[1].title, '下架曲目')
        assert.equal(items[1].unavailableReason, 'notFound')
        assert.ok(
          fixture.diagnostics.some((entry) => entry.stage === 'track.mid-unavailable' && entry.code === 'notFound')
        )
      }
      const requests = fixture.requests
        .filter((request) => request.body.length)
        .map((request) => JSON.parse(new TextDecoder().decode(request.body)))
      assert.ok(
        requests.some((request) => request.request?.param?.song_id === 99 && request.request.param.song_mid === '')
      )
    } finally {
      fixture.instance.shutdown()
    }
  }
})

test('manifest and descriptor use the current contract without legacy network host lists', async () => {
  const manifest = JSON.parse(await readFile(resolve(project, 'manifest.json'), 'utf8'))
  assert.equal(manifest.descriptor.contractVersion, 3)
  assert.ok(!('coverHosts' in manifest.descriptor))
  assert.ok(!('httpHosts' in manifest.permissions))
  assert.ok(!('websocketHosts' in manifest.permissions))
  const fixture = await component()
  try {
    const descriptor = fixture.call('music.descriptor', null).data
    assert.equal(descriptor.contractVersion, 3)
    assert.ok(!('coverHosts' in descriptor))
  } finally {
    fixture.instance.shutdown()
  }
})

test('account writes are disabled by default and require the adapter switch', async () => {
  const manifest = JSON.parse(await readFile(resolve(project, 'manifest.json'), 'utf8'))
  assert.equal(manifest.settings.fields[0].key, 'writes-enabled')
  assert.equal(manifest.settings.fields[0].default, false)
  const fixture = await component({ credential: await credentialFixture() })
  const playlist = { source: 'qqmusic', kind: 'playlist', id: '123' }
  const track = { source: 'qqmusic', kind: 'track', id: 'SongMID' }
  try {
    for (const request of [
      { operation: 'setFavorite', track, liked: true },
      { operation: 'createPlaylist', name: '新歌单', private: false },
      { operation: 'updatePlaylist', playlist, name: '改名', description: '' },
      { operation: 'deletePlaylist', playlist },
      { operation: 'playlistTrack', playlist, track, add: true },
      { operation: 'dislike', track }
    ]) {
      const result = fixture.call('music.business', request)
      assert.equal(result.status, 'error', request.operation)
      assert.equal(result.data.code, 'permissionDenied', request.operation)
    }
    assert.equal(fixture.requests.length, 0)
    const explicitlyDisabled = fixture.call(
      'music.business',
      { operation: 'createPlaylist', name: '新歌单', private: false },
      { 'writes-enabled': false }
    )
    assert.equal(explicitlyDisabled.data.code, 'permissionDenied')
    const enabled = fixture.call(
      'music.business',
      { operation: 'createPlaylist', name: '新歌单', private: false },
      { 'writes-enabled': true }
    )
    assert.equal(enabled.status, 'ok', JSON.stringify(enabled))
  } finally {
    fixture.instance.shutdown()
  }
})

test('favorites write through the liked directory and skip an already-satisfied state', async () => {
  const credential = await credentialFixture()
  const likedSongs = Array.from({ length: 60 }, (_, index) => ({
    ...fixtureTrack,
    mid: `Liked${index}`
  }))
  const fixture = await component({ credential, playlistSongs: likedSongs })
  try {
    const descriptor = fixture.call('music.descriptor', null).data
    assert.equal(descriptor.contractVersion, 3)
    assert.ok(!('coverHosts' in descriptor))
    for (const capability of ['favorites', 'playlistWrite', 'recommendations', 'privateFm'])
      assert.ok(descriptor.capabilities.includes(capability), capability)
    assert.ok(!descriptor.capabilities.includes('favoritesRead'))
    const snapshot = fixture.call('music.business', { operation: 'favorites' })
    assert.equal(snapshot.status, 'ok', JSON.stringify(snapshot))
    assert.equal(snapshot.data.type, 'favorites')
    assert.equal(snapshot.data.data.length, 60)
    assert.deepEqual(snapshot.data.data[0], { source: 'qqmusic', kind: 'track', id: 'Liked0' })
    assert.equal(snapshot.data.data[59].id, 'Liked59')
    const track = { source: 'qqmusic', kind: 'track', id: 'SongMID' }
    const disabled = fixture.call('music.business', {
      operation: 'setFavorite',
      track,
      liked: true
    })
    assert.equal(disabled.status, 'error')
    assert.equal(disabled.data.code, 'permissionDenied')
    assert.equal(
      fixture.requests.some((request) => {
        if (!request.body.length) return false
        const body = JSON.parse(new TextDecoder().decode(request.body))
        return body.req_0?.module === 'music.musicasset.PlaylistDetailWrite'
      }),
      false
    )
    const enabled = { 'writes-enabled': true }
    const write = fixture.call('music.business', {
      operation: 'setFavorite',
      track,
      liked: true
    }, enabled)
    assert.equal(write.status, 'ok', JSON.stringify(write))
    assert.equal(write.data.type, 'write')
    assert.ok(write.data.data.operations.includes('favorites'))
    const favoriteWrites = () =>
      fixture.requests
        .filter((request) => request.body.length)
        .map((request) => JSON.parse(new TextDecoder().decode(request.body)))
        .filter((body) => body.req_0?.module === 'music.musicasset.PlaylistDetailWrite')
        .filter((body) => body.req_0.param.dirId === 201)
    assert.equal(favoriteWrites().length, 1)
    assert.deepEqual(favoriteWrites()[0].req_0.param.v_songInfo, [
      { songId: fixtureTrack.id, songType: 0 }
    ])
    const unchanged = fixture.call(
      'music.business',
      { operation: 'setFavorite', track, liked: true },
      enabled
    )
    assert.equal(unchanged.status, 'ok', JSON.stringify(unchanged))
    assert.equal(favoriteWrites().length, 1)
    const remove = fixture.call(
      'music.business',
      { operation: 'setFavorite', track, liked: false },
      enabled
    )
    assert.equal(remove.status, 'ok', JSON.stringify(remove))
    assert.equal(favoriteWrites().length, 2)
    assert.equal(favoriteWrites()[1].req_0.method, 'DelSonglist')
  } finally {
    fixture.instance.shutdown()
  }
})

test('discovery exposes recommended and square playlists, categories, radar and playback feeds', async () => {
  const credential = await credentialFixture()
  const fixture = await component({ credential })
  try {
    const recommended = fixture.call('music.business', {
      operation: 'recommendedPlaylists',
      section: 'recommended',
      category: '全部',
      order: 'hot',
      page: { cursor: null, limit: 5 }
    })
    assert.equal(recommended.status, 'ok', JSON.stringify(recommended))
    assert.equal(recommended.data.type, 'entities')
    const item = recommended.data.data.items[0]
    assert.equal(item.reference.id, '7001')
    assert.equal(item.name, 'Recommended playlist')
    assert.equal(item.trackCount, 12)
    assert.equal(item.playCount, 345)
    assert.equal(item.cover.reference, 'url:https://y.gtimg.cn/recommended.jpg')
    assert.ok(recommended.data.data.nextCursor)

    const categories = fixture.call('music.business', { operation: 'categories' })
    assert.equal(categories.status, 'ok', JSON.stringify(categories))
    assert.deepEqual(categories.data.data, [
      { name: '全部', group: '热门' },
      { name: '流行', group: '流派' }
    ])
    const square = fixture.call('music.business', {
      operation: 'recommendedPlaylists',
      section: 'square',
      category: '流行',
      order: 'new',
      page: { cursor: null, limit: 5 }
    })
    assert.equal(square.status, 'ok', JSON.stringify(square))
    assert.equal(square.data.data.items[0].reference.id, '8001')
    assert.equal(square.data.data.items[0].cover.reference, 'url:https://y.gtimg.cn/square.jpg')
    const squareUrl = fixture.requests
      .map((request) => new URL(request.url))
      .find((url) => url.pathname.includes('fcg_get_diss_by_tag.fcg'))
    assert.equal(squareUrl.searchParams.get('categoryId'), '6')
    assert.equal(squareUrl.searchParams.get('sortId'), '2')

    const radar = fixture.call('music.business', { operation: 'radar' })
    assert.equal(radar.status, 'ok', JSON.stringify(radar))
    assert.equal(radar.data.data.reference.id, 'radar')
    const radarTracks = fixture.call('music.business', {
      operation: 'tracks',
      entity: radar.data.data.reference,
      page: { cursor: null, limit: 25 }
    })
    assert.equal(radarTracks.status, 'ok', JSON.stringify(radarTracks))
    assert.equal(radarTracks.data.data.items[0].reference.id, 'RadarMID')
    assert.equal(radarTracks.data.data.nextCursor, null)

    const daily = fixture.call('music.business', {
      operation: 'recommendedTracks',
      kind: 'daily'
    })
    assert.equal(daily.status, 'ok', JSON.stringify(daily))
    assert.equal(daily.data.data.items[0].reference.id, 'SongMID')
    assert.equal(daily.data.data.nextCursor, null)
    const firstFm = fixture.call('music.business', {
      operation: 'recommendedTracks',
      kind: 'fm'
    })
    const secondFm = fixture.call('music.business', {
      operation: 'recommendedTracks',
      kind: 'fm'
    })
    assert.equal(firstFm.status, 'ok', JSON.stringify(firstFm))
    assert.equal(secondFm.status, 'ok', JSON.stringify(secondFm))
    const fmPages = fixture.requests
      .filter((request) => request.body.length)
      .map((request) => JSON.parse(new TextDecoder().decode(request.body)))
      .filter((body) => body.req_0?.method === 'GetRadarSong')
      .map((body) => body.req_0.param.Page)
    assert.deepEqual(fmPages.slice(-2), [1, 2])

    const dislike = fixture.call('music.business', {
      operation: 'dislike',
      track: { source: 'qqmusic', kind: 'track', id: 'SongMID' }
    }, { 'writes-enabled': true })
    assert.equal(dislike.status, 'ok', JSON.stringify(dislike))
    assert.ok(
      fixture.requests.some((request) => {
        if (!request.body.length) return false
        const body = JSON.parse(new TextDecoder().decode(request.body))
        return (
          body.req_0?.module === 'music.feedback.FeedbackBlack' &&
          body.req_0.method === 'AddDislike'
        )
      })
    )

    const artists = fixture.call('music.business', {
      operation: 'libraryCollections',
      kind: 'artist',
      filter: 'all',
      page: { cursor: null, limit: 25 }
    })
    assert.equal(artists.status, 'ok', JSON.stringify(artists))
    assert.equal(artists.data.data.items[0].reference.id, 'ArtistMID')
    assert.equal(artists.data.data.items[0].name, 'Followed artist')
  } finally {
    fixture.instance.shutdown()
  }
})

test('playlist writes create, edit, add, remove and delete owned playlists only', async () => {
  const credential = await credentialFixture()
  const fixture = await component({ credential })
  try {
    const enabled = { 'writes-enabled': true }
    const created = fixture.call('music.business', {
      operation: 'createPlaylist',
      name: '新的歌单',
      private: true
    }, enabled)
    assert.equal(created.status, 'ok', JSON.stringify(created))
    assert.equal(created.data.type, 'write')
    const addRequest = fixture.requests
      .filter((request) => request.body.length)
      .map((request) => JSON.parse(new TextDecoder().decode(request.body)))
      .find((body) => body.req_0?.method === 'AddPlaylist')
    assert.equal(addRequest.req_0.param.dirName, '新的歌单')
    assert.equal(addRequest.req_0.param.dirShow, 2)

    const updated = fixture.call('music.business', {
      operation: 'updatePlaylist',
      playlist: { source: 'qqmusic', kind: 'playlist', id: '9001' },
      name: '改名歌单',
      description: '新简介'
    }, enabled)
    assert.equal(updated.status, 'ok', JSON.stringify(updated))
    const editRequest = fixture.requests
      .filter((request) => request.body.length)
      .map((request) => JSON.parse(new TextDecoder().decode(request.body)))
      .find((body) => body.req_0?.method === 'EditPlaylist')
    assert.equal(editRequest.req_0.param.mask, 95)
    assert.equal(editRequest.req_0.param.dirNewName, '改名歌单')
    assert.equal(editRequest.req_0.param.dirNewDesc, '新简介')

    for (const add of [true, false]) {
      const changed = fixture.call('music.business', {
        operation: 'playlistTrack',
        playlist: { source: 'qqmusic', kind: 'playlist', id: '9001' },
        track: { source: 'qqmusic', kind: 'track', id: 'SongMID' },
        add
      }, enabled)
      assert.equal(changed.status, 'ok', JSON.stringify(changed))
    }
    const trackWrites = fixture.requests
      .filter((request) => request.body.length)
      .map((request) => JSON.parse(new TextDecoder().decode(request.body)))
      .filter(
        (body) =>
          body.req_0?.module === 'music.musicasset.PlaylistDetailWrite' &&
          body.req_0.param.dirId === 50
      )
      .map((body) => body.req_0.method)
    assert.deepEqual(trackWrites, ['AddSonglist', 'DelSonglist'])

    const foreign = fixture.call('music.business', {
      operation: 'playlistTrack',
      playlist: { source: 'qqmusic', kind: 'playlist', id: '9999' },
      track: { source: 'qqmusic', kind: 'track', id: 'SongMID' },
      add: true
    }, enabled)
    assert.equal(foreign.status, 'error')
    assert.equal(foreign.data.code, 'invalidData')

    const removed = fixture.call('music.business', {
      operation: 'deletePlaylist',
      playlist: { source: 'qqmusic', kind: 'playlist', id: '9001' }
    }, enabled)
    assert.equal(removed.status, 'ok', JSON.stringify(removed))
    const lists = fixture.call('music.business', {
      operation: 'libraryCollections',
      kind: 'playlist',
      filter: 'created',
      page: { cursor: null, limit: 25 }
    })
    assert.equal(lists.status, 'ok', JSON.stringify(lists))
    assert.deepEqual(
      lists.data.data.items.map((item) => item.reference.id),
      ['123']
    )
  } finally {
    fixture.instance.shutdown()
  }
})

test('public playlists read bounded upstream pages and preserve cursor order', async () => {
  const playlistSongs = Array.from({ length: 1000 }, (_, index) => ({
    ...fixtureTrack,
    mid: `Song${index}`
  }))
  const fixture = await component({ playlistSongs })
  try {
    let cursor = null
    for (let page = 0; page < 2; page++) {
      const result = fixture.call('music.business', {
        operation: 'tracks',
        entity: { source: 'qqmusic', kind: 'playlist', id: '123' },
        page: { cursor, limit: 25 }
      })
      assert.equal(result.status, 'ok', JSON.stringify(result))
      assert.equal(result.data.data.items.length, 25)
      assert.equal(result.data.data.items[0].reference.id, `Song${page * 25}`)
      cursor = result.data.data.nextCursor
      assert.ok(cursor)
    }
    const calls = fixture.requests
      .map((request) => {
        try {
          return JSON.parse(new TextDecoder().decode(request.body))
        } catch {
          return null
        }
      })
      .filter((body) => body?.request?.module === 'music.srfDissInfo.aiDissInfo')
    assert.equal(calls.length, 2)
    assert.ok(
      calls.every(
        (body) =>
          body.request.method === 'uniform_get_Dissinfo' &&
          body.comm.QIMEI === '1234567890123456'
      )
    )
  } finally {
    fixture.instance.shutdown()
  }
})
test('HEAD redirect final URL becomes the delivered playback URL without a client redirect loop', async () => {
  const credential = await credentialFixture()
  const finalUrl = 'https://user:secret@edge.example:9443/music/F000AudioMID.flac?token=final'
  const fixture = await component({ credential, streamFinalUrl: finalUrl })
  try {
    const result = fixture.call('music.resolve-playback', {
      track: { source: 'qqmusic', kind: 'track', id: 'SongMID' },
      preferredQuality: 'lossless',
      allowDowngrade: false
    })
    assert.equal(result.status, 'ok', JSON.stringify(result))
    assert.equal(result.data.url, finalUrl)
    assert.equal(fixture.requests.filter((request) => request.method === 'HEAD').length, 1)
  } finally {
    fixture.instance.shutdown()
  }
})

test('plaintext resources report actual quality and reject previews, unknown size and forbidden downgrade', async () => {
  const credential = await credentialFixture()
  const request = {
    track: { source: 'qqmusic', kind: 'track', id: 'SongMID' },
    preferredQuality: 'lossless',
    allowDowngrade: false
  }
  for (const options of [
    {},
    { resource: 'preview' },
    { resource: 'unknown' },
    { resource: 'forbidden' },
    { resource: 'encrypted' },
    { resource: 'lower-quality' },
    { flacSize: 0 },
    { flacSize: 0, downgrade: true }
  ]) {
    const fixture = await component({ credential, ...options })
    try {
      const result = fixture.call('music.resolve-playback', {
        ...request,
        allowDowngrade: options.downgrade ?? false
      })
      if (options.resource || (options.flacSize === 0 && !options.downgrade)) {
        assert.equal(result.status, 'error')
        assert.equal(
          result.data.code,
          ['preview', 'unknown', 'encrypted', 'lower-quality'].includes(options.resource)
            ? 'invalidData'
            : 'permissionDenied'
        )
        const stage = ['preview', 'encrypted', 'lower-quality'].includes(options.resource)
          ? 'playback.filename'
          : options.resource === 'forbidden'
            ? 'playback.http-403'
            : options.resource === 'unknown'
              ? 'playback.content-length'
              : 'playback.file-size'
        assert.ok(
          fixture.diagnostics.some((entry) => entry.stage === stage),
          JSON.stringify(fixture.diagnostics)
        )
      } else {
        assert.equal(result.status, 'ok', JSON.stringify(result))
        assert.equal(result.data.metadata.actualQuality, options.downgrade ? 'exhigh' : 'lossless')
        assert.equal(result.data.metadata.extent.kind, 'full')
      }
    } finally {
      fixture.instance.shutdown()
    }
  }
})
test('authorized plaintext links may use a canonical filename different from the Vkey request filename', async () => {
  const credential = await credentialFixture()
  for (const [quality, filename] of [
    ['standard', 'M500AudioMID.mp3'],
    ['exhigh', 'M800AudioMID.mp3'],
    ['lossless', 'F000AudioMID.flac']
  ]) {
    const fixture = await component({ credential, resource: 'canonical-file' })
    try {
      const result = fixture.call('music.resolve-playback', {
        track: { source: 'qqmusic', kind: 'track', id: 'SongMID' },
        preferredQuality: quality,
        allowDowngrade: false
      })
      assert.equal(result.status, 'ok', JSON.stringify(result))
      assert.equal(new URL(result.data.url).pathname.split('/').pop(), filename)
      assert.equal(result.data.metadata.actualQuality, quality)
      assert.equal(result.data.metadata.extent.kind, 'full')
      assert.ok(fixture.requests.some((request) => request.method === 'HEAD'))
    } finally {
      fixture.instance.shutdown()
    }
  }
})

test('empty playback addresses preserve the upstream per-song result without logging credentials or URLs', async () => {
  const fixture = await component({
    credential: await credentialFixture(),
    resource: 'empty'
  })
  try {
    const result = fixture.call('music.resolve-playback', {
      track: { source: 'qqmusic', kind: 'track', id: 'SongMID' },
      preferredQuality: 'standard',
      allowDowngrade: false
    })
    assert.equal(result.status, 'error')
    assert.equal(result.data.code, 'sourceUnavailable')
    assert.ok(
      fixture.diagnostics.some((entry) => entry.stage === 'playback.vkey-empty.M500' && entry.code === 'upstream-1000'),
      JSON.stringify(fixture.diagnostics)
    )
    assert.ok(!JSON.stringify(fixture.diagnostics).includes('fixture-sensitive-key'))
    assert.ok(!JSON.stringify(fixture.diagnostics).includes('https://'))
  } finally {
    fixture.instance.shutdown()
  }
})

test('a disconnected QR channel fails explicitly and releases its transport', async () => {
  const fixture = await component()
  try {
    const begin = fixture.start('qq')
    fixture.sockets.clear()
    const event = fixture.event({ kind: 'closed', socket: 1 })
    assert.equal(event.status, 'ok')
    let result
    for (let i = 0; i < 5; i++) {
      result = fixture.call('music.account', {
        operation: 'pollLogin',
        key: begin.data.data.key
      })
      if (result.data?.data?.code === 800) break
    }
    assert.equal(result.data.data.code, 800)
    assert.equal(fixture.published(), null)
  } finally {
    fixture.instance.shutdown()
  }
  assert.equal(fixture.sockets.size, 0)
})

test('QQ device limit rejection keeps the real reason and skips fabricated credential fallback', async () => {
  const fixture = await component({ loginExchangeCode: 20279 })
  try {
    const begin = fixture.start('qq')
    assert.equal(begin.status, 'ok', JSON.stringify(begin))
    fixture.confirm('qq')
    let progress
    for (let i = 0; i < 5; i++) {
      progress = fixture.call('music.account', {
        operation: 'pollLogin',
        key: begin.data.data.key
      })
      if (progress.data?.data?.code === 800) break
    }
    assert.equal(progress.status, 'ok', JSON.stringify(progress))
    assert.equal(progress.data.data.code, 800)
    assert.match(progress.data.data.message, /登录设备数超限/)
    assert.equal(fixture.published(), null)
    assert.ok(
      !fixture.requests.some((request) => {
        try {
          return new TextDecoder().decode(request.body).includes('GetLoginUserInfo')
        } catch {
          return false
        }
      }),
      'a rejected QR exchange must not retry with the raw cookie token'
    )
    const backoff = JSON.parse(fixture.states.get('login-backoff'))
    assert.ok(backoff.nextAt > 0)
  } finally {
    fixture.instance.shutdown()
  }
})

test('QQ login backoff persists across a fresh Component store', async () => {
  const states = new Map()
  const first = await component({ loginExchangeCode: 20279, sharedStates: states })
  try {
    const begin = first.start('qq')
    first.confirm('qq')
    let progress
    for (let i = 0; i < 5; i++) {
      progress = first.call('music.account', {
        operation: 'pollLogin',
        key: begin.data.data.key
      })
      if (progress.data?.data?.code === 800) break
    }
    assert.equal(progress.data.data.code, 800)
  } finally {
    first.instance.shutdown()
  }
  const second = await component({ sharedStates: states })
  try {
    const preparation = JSON.parse(
      second.instance.call(
        'music.prepare-login',
        JSON.stringify({
          session: { source: 'qqmusic' },
          request: { operation: 'beginLogin', method: 'qq' }
        })
      )
    )
    assert.equal(preparation.status, 'error', JSON.stringify(preparation))
    assert.equal(preparation.data.code, 'rateLimited')
    assert.ok(preparation.data.retryAfterMs > 0)
    assert.ok(
      !second.requests.some((request) =>
        new TextDecoder().decode(request.body).includes('CreateQRCode')
      )
    )
  } finally {
    second.instance.shutdown()
  }
})

test('library lists exclude the system likes directory before pagination but retain a same-name regular playlist', async () => {
  const credential = await credentialFixture()
  const fixture = await component({
    credential,
    createdPlaylists: [
      { tid: 900, dirId: 201, dirName: '我喜欢', dirShow: 2 },
      { tid: 901, dirId: 1, dirName: '我喜欢', dirShow: 2 }
    ]
  })
  try {
    for (const filter of ['created', 'all']) {
      const result = fixture.call('music.business', {
        operation: 'libraryCollections',
        kind: 'playlist',
        filter,
        page: { cursor: null, limit: 25 }
      })
      assert.equal(result.status, 'ok', JSON.stringify(result))
      assert.deepEqual(
        result.data.data.items.map((item) => item.reference.id),
        ['901']
      )
      assert.equal(result.data.data.nextCursor, null)
    }
    const summary = fixture.call('music.business', {
      operation: 'librarySummary'
    })
    assert.equal(summary.status, 'ok', JSON.stringify(summary))
    assert.equal(summary.data.data.likedPlaylist.reference.id, 'liked')
  } finally {
    fixture.instance.shutdown()
  }
})
