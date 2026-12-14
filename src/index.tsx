import { Hono } from 'hono'
import { jsx } from 'hono/jsx'
import type { FC, PropsWithChildren } from 'hono/jsx'
import { ICON_PNG_BASE64 } from './icon'

// --- UUID v7 Helper ---
// 48-bit unix timestamp (big-endian) + version/variant bits + random bytes.
function uuidv7(): string {
  const now = BigInt(Date.now());
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  // write 48-bit timestamp into bytes[0..5]
  let t = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// --- Types ---
type Bindings = {
  DB: D1Database
  // 任意: 設定すると iss / aud を固定して検証する
  CF_ACCESS_TEAM_DOMAIN?: string // 例: "your-team.cloudflareaccess.com"
  CF_ACCESS_AUD?: string // AccessアプリケーションのAUDタグ
}

type UserProfile = { user_id: string; name: string; icon_url: string }
type Room = { id: string; name: string; emoji: string; created_at: string }
type Payment = { id: string; user_id: string; amount: number; note: string; created_at: string; name: string; icon_url: string }
type UserWithBalance = {
  user_id: string
  name: string
  icon_url: string
  total_paid: number
}

const app = new Hono<{ Bindings: Bindings }>()

// --- Current User (Cloudflare Access) ---
// Access の JWT（Cf-Access-Jwt-Assertion）を署名検証して sub を取り出す。
type CurrentUser = { user_id: string; name: string; icon_url: string }

const b64urlToBytes = (s: string): Uint8Array => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')
  return Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
}

// JWKSキャッシュ（kid -> CryptoKey）
const jwksCache = new Map<string, CryptoKey>()

const verifyAccessJwt = async (jwt: string, env: Bindings): Promise<string | null> => {
  try {
    const [headerB64, payloadB64, signatureB64] = jwt.split('.')
    if (!headerB64 || !payloadB64 || !signatureB64) return null
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(headerB64))) as { kid?: string; alg?: string }
    const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(payloadB64))) as {
      sub?: string; iss?: string; aud?: string | string[]; exp?: number
    }
    if (header.alg !== 'RS256' || !header.kid || !claims.sub || !claims.iss) return null
    if (!claims.exp || claims.exp * 1000 < Date.now()) return null

    const issUrl = new URL(claims.iss)
    if (issUrl.protocol !== 'https:' || !issUrl.hostname.endsWith('.cloudflareaccess.com')) return null
    if (env.CF_ACCESS_TEAM_DOMAIN && issUrl.hostname !== env.CF_ACCESS_TEAM_DOMAIN) return null
    if (env.CF_ACCESS_AUD) {
      const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
      if (!auds.includes(env.CF_ACCESS_AUD)) return null
    }

    let key = jwksCache.get(header.kid)
    if (!key) {
      const res = await fetch(`https://${issUrl.hostname}/cdn-cgi/access/certs`)
      if (!res.ok) return null
      const jwks = await res.json() as { keys: (JsonWebKey & { kid: string })[] }
      const jwk = jwks.keys.find((k) => k.kid === header.kid)
      if (!jwk) return null
      key = await crypto.subtle.importKey(
        'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
      )
      jwksCache.set(header.kid, key)
    }

    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlToBytes(signatureB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`)
    )
    return ok ? claims.sub : null
  } catch {
    return null
  }
}

const getCurrentUser = async (c: { env: Bindings; req: { header: (name: string) => string | undefined } }): Promise<CurrentUser | null> => {
  const jwt = c.req.header('cf-access-jwt-assertion')
  if (!jwt) return null
  const sub = await verifyAccessJwt(jwt, c.env)
  if (!sub) return null
  const user = await c.env.DB.prepare(`
    SELECT u.id AS user_id, p.name, p.icon_url
    FROM users u JOIN user_profiles p ON p.user_id = u.id
    WHERE u.cf_access_sub = ?
    `).bind(sub).first<CurrentUser>()
  return user ?? null
}

// --- UI Components ---
const Layout: FC<PropsWithChildren<{ roomId?: string }>> = ({ children, roomId }) => (
  <html lang="ja">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Shamo - Shared Money Management</title>
      <link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials" />
      <link rel="icon" href="/favicon.ico" sizes="any" />
      <link rel="icon" type="image/png" href="/icon.png" />
      <link rel="apple-touch-icon" href="/icon.png" />
      <meta name="theme-color" content="#312e81" />
      <meta name="mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-capable" content="yes" />
      <meta name="apple-mobile-web-app-status-bar-style" content="default" />
      <script src="https://cdn.tailwindcss.com"></script>
    </head>
    <body class="bg-slate-50 text-slate-900 min-h-screen antialiased">
      <nav class="bg-indigo-900 text-white p-4 sticky top-0 z-50 shadow-md">
        <div class="max-w-xl mx-auto flex justify-between items-center">
          <a href="/" class="text-xl font-black tracking-tighter flex items-center gap-1"><img src="/icon.png" alt="" class="w-7 h-7 rounded-md" /> Shamo</a>
          {roomId && (
            <a href={`/rooms/${roomId}/users`} class="text-xs bg-indigo-700 hover:bg-indigo-600 transition px-3 py-2 rounded-full font-bold flex items-center gap-1">
              ➕ メンバー追加 / 招待
            </a>
          )}
        </div>
      </nav>
      <main class="max-w-xl mx-auto p-4 space-y-6">{children}</main>
    </body>
  </html>
)

const Avatar: FC<{ url: string; name: string }> = ({ url, name }) => {
  if (url && url.startsWith('http')) {
    return <img src={url} alt={name} class="w-10 h-10 rounded-full object-cover border-2 border-white shadow" />
  }
  return (
    <div class="w-10 h-10 rounded-full bg-gradient-to-tr from-indigo-600 to-violet-500 text-white flex items-center justify-center font-bold text-sm shadow">
      {name ? name.charAt(0) : '👤'}
    </div>
  )
}

// 支払い項目コンポーネント（ダッシュボードと全件表示ページで共通化・削除ボタン付 💡）
const PaymentItem: FC<{ p: Payment; roomId: string; members?: { user_id: string; name: string }[] }> = ({ p, roomId, members }) => (
  <div class="bg-white p-3.5 rounded-xl border border-slate-200/50 shadow-sm">
    <div class="flex items-center justify-between gap-3">
      <div class="flex items-center gap-3 min-w-0">
        <Avatar url={p.icon_url} name={p.name} />
        <div class="min-w-0">
          <div class="font-bold text-slate-800 text-sm truncate">{p.name}</div>
          <div class="text-xs text-slate-500 truncate">{p.note || '支出の記録'}</div>
        </div>
      </div>
      <div class="flex items-center gap-2.5 shrink-0">
        <div class="font-mono font-black text-slate-900 text-base">
          ¥{p.amount.toLocaleString()}
        </div>
        <form method="post" action={`/rooms/${roomId}/payments/${p.id}/delete`} class="m-0">
          <button type="submit" class="text-xs text-red-500 hover:text-red-700 bg-red-50 hover:bg-red-100 p-1.5 rounded-lg transition font-bold" onclick="return confirm('この支払いを削除してよろしいですか？')">
            ✕
          </button>
        </form>
      </div>
    </div>
    {members && members.length > 0 && (
      <details class="mt-2">
        <summary class="text-xs font-bold text-indigo-600 cursor-pointer">編集</summary>
        <form method="post" action={`/rooms/${roomId}/payments/${p.id}/edit`} class="mt-2 space-y-2">
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-xs font-bold text-slate-500 mb-1">支払った人</label>
              <select name="user_id" class="w-full border rounded-lg p-2 text-sm bg-slate-50">
                {members.map(m => <option value={m.user_id} selected={m.user_id === p.user_id}>{m.name}</option>)}
              </select>
            </div>
            <div>
              <label class="block text-xs font-bold text-slate-500 mb-1">金額（円）</label>
              <input type="number" name="amount" value={p.amount} min="1" required class="w-full border rounded-lg p-2 text-sm bg-slate-50" />
            </div>
          </div>
          <div>
            <label class="block text-xs font-bold text-slate-500 mb-1">メモ</label>
            <input type="text" name="note" value={p.note || ''} class="w-full border rounded-lg p-2 text-sm bg-slate-50" />
          </div>
          <button type="submit" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-lg text-sm transition">保存する</button>
        </form>
      </details>
    )}
  </div>
)

// --- Routes ---

// 1. Landing / Room Creation
// PWA: アイコンとマニフェスト
app.get('/icon.png', (c) => {
  const bytes = Uint8Array.from(atob(ICON_PNG_BASE64), (ch) => ch.charCodeAt(0))
  return c.body(bytes, 200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' })
})

app.get('/favicon.ico', (c) => {
  const png = Uint8Array.from(atob(ICON_PNG_BASE64), (ch) => ch.charCodeAt(0))
  // ICOコンテナにPNGを包む（width/height 0 = 256以上）
  const ico = new Uint8Array(22 + png.length)
  const view = new DataView(ico.buffer)
  view.setUint16(0, 0, true) // reserved
  view.setUint16(2, 1, true) // type: icon
  view.setUint16(4, 1, true) // count
  ico[6] = 0 // width
  ico[7] = 0 // height
  ico[8] = 0 // palette
  ico[9] = 0 // reserved
  view.setUint16(10, 1, true) // color planes
  view.setUint16(12, 32, true) // bits per pixel
  view.setUint32(14, png.length, true)
  view.setUint32(18, 22, true) // offset
  ico.set(png, 22)
  return c.body(ico, 200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=86400' })
})

app.get('/manifest.webmanifest', (c) => c.json({
  name: 'Shamo',
  short_name: 'Shamo',
  start_url: '/',
  display: 'standalone',
  background_color: '#f5f0dc',
  theme_color: '#312e81',
  icons: [
    { src: '/icon.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
}, 200, { 'Content-Type': 'application/manifest+json' }))

app.get('/', async (c) => {
  const currentUser = await getCurrentUser(c)
  const rooms = currentUser
    ? (await c.env.DB.prepare(`
        SELECT r.*,
               (SELECT COUNT(*) FROM room_users ru2 WHERE ru2.room_id = r.id) AS member_count,
               (SELECT COALESCE(SUM(amount), 0) FROM payments pay WHERE pay.room_id = r.id) AS total_amount
        FROM rooms r
        JOIN room_users ru ON ru.room_id = r.id
        WHERE ru.user_id = ?
        ORDER BY r.created_at DESC
      `).bind(currentUser.user_id).all<Room & { member_count: number; total_amount: number }>()).results
    : []

  return c.html(
    <Layout>
      <div class="text-center py-8 space-y-4">
        <h1 class="text-4xl font-extrabold tracking-tight text-slate-900">共有でお金を<br />管理する。</h1>
        <p class="text-sm text-slate-500 max-w-sm mx-auto">割り勘や旅費の精算に。メンバーだけが見られる共有家計簿。</p>
        {currentUser && (
          <p class="text-xs text-slate-400">ログイン中: {currentUser.name}</p>
        )}
      </div>


      {rooms.length > 0 && (
        <section class="space-y-3">
          <h2 class="text-sm font-bold text-slate-400 uppercase tracking-wider">🏠 あなたのルーム ({rooms.length}件)</h2>
          <div class="space-y-2">
            {rooms.map(r => (
              <a href={`/rooms/${r.id}`} class="block bg-white p-4 rounded-2xl border border-slate-200/60 shadow-sm hover:border-indigo-300 transition">
                <div class="flex items-center justify-between gap-3">
                  <div class="flex items-center gap-2 min-w-0">
                    <span class="text-xl">{r.emoji}</span>
                    <span class="font-bold text-slate-800 truncate">{r.name}</span>
                  </div>
                  <span class="font-mono font-black text-indigo-600 shrink-0">¥{r.total_amount.toLocaleString()}</span>
                </div>
                <div class="text-xs text-slate-400 mt-1">メンバー {r.member_count}人</div>
              </a>
            ))}
          </div>
        </section>
      )}

      <form method="post" action="/rooms" class="bg-white p-5 rounded-2xl shadow-sm border border-slate-200/60 space-y-4">
        <h2 class="text-lg font-bold text-slate-800">新しいルームを作成</h2>
        <div>
          <label class="block text-xs font-bold text-slate-400 mb-1">ルーム名</label>
          <input name="room_name" placeholder="沖縄旅行、シェアハウスの生活費など" class="w-full border border-slate-200 p-3 rounded-xl bg-slate-50/50 outline-none focus:border-indigo-500 text-sm" required />
        </div>
        <button type="submit" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-3.5 rounded-xl transition shadow-sm">
          ルームを作成する
        </button>
      </form>
    </Layout>
  )
})

// --- Validation Helpers ---
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const isPositiveInt = (v: string): boolean => /^[1-9]\d*$/.test(v)

// 2. Room Creation Logic（作成者はログイン中のユーザー）
app.post('/rooms', async (c) => {
  const currentUser = await getCurrentUser(c)
  if (!currentUser) return c.text('ユーザーが紐付けられていません。', 403)

  const body = await c.req.parseBody()
  const roomName = str(body.room_name)
  if (!roomName) return c.text('ルーム名は必須です。', 400)

  const roomId = uuidv7()
  const now = new Date().toISOString()

  await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO rooms (id, name, emoji, created_at) VALUES (?, ?, ?, ?)").bind(roomId, roomName, '💰', now),
    c.env.DB.prepare("INSERT INTO room_users (room_id, user_id, payments_total_amount, created_at) VALUES (?, ?, ?, ?)").bind(roomId, currentUser.user_id, 0, now)
  ])

  return c.redirect(`/rooms/${roomId}`)
})

// ルーム配下はメンバーだけアクセスできる
const requireRoomMember = async (c: any, next: any) => {
  const roomId = c.req.param('id')
  const currentUser = await getCurrentUser(c)
  if (!currentUser) return c.text('ユーザーが紐付けられていません。', 403)
  const member = await c.env.DB.prepare(
    'SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?'
  ).bind(roomId, currentUser.user_id).first()
  if (!member) return c.text('このルームのメンバーではありません。', 403)
  await next()
}
app.use('/rooms/:id', requireRoomMember)
app.use('/rooms/:id/*', requireRoomMember)

// 3. Room Dashboard (直近20件のみ表示 💡)
app.get('/rooms/:id', async (c) => {
  const roomId = c.req.param('id')
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first<Room>()

  if (!room) return c.text("Room Not Found", 404)

  const usersWithBalance = await c.env.DB.prepare(`
    SELECT
      p.user_id,
      p.name,
      p.icon_url,
      COALESCE(SUM(pay.amount), 0) AS total_paid
    FROM user_profiles p
    JOIN room_users ru ON p.user_id = ru.user_id
    LEFT JOIN payments pay ON p.user_id = pay.user_id AND pay.room_id = ru.room_id
    WHERE ru.room_id = ?
    GROUP BY p.user_id
  `).bind(roomId).all<UserWithBalance>()

  // 直近20件のみ取得 💡
  const payments = await c.env.DB.prepare(`
    SELECT pay.*, prof.name, prof.icon_url FROM payments pay
    JOIN user_profiles prof ON pay.user_id = prof.user_id
    WHERE pay.room_id = ?
    ORDER BY pay.created_at DESC
    LIMIT 20
  `).bind(roomId).all<Payment>()

  // 誘導判定用に総件数をカウント 💡
  const countResult = await c.env.DB.prepare(`
    SELECT COUNT(*) as count FROM payments WHERE room_id = ?
  `).bind(roomId).first<{ count: number }>()

  const totalCount = countResult?.count || 0

  // 支出合計は全件合計を出すために別途SUM 💡
  const sumResult = await c.env.DB.prepare(`
    SELECT SUM(amount) as total FROM payments WHERE room_id = ?
  `).bind(roomId).first<{ total: number | null }>()

  const totalAmount = sumResult?.total || 0

  const currentUser = await getCurrentUser(c)

  return c.html(
    <Layout roomId={roomId}>
      <div class="bg-white p-5 rounded-2xl border border-slate-200/60 shadow-sm flex flex-col gap-3">
        <div class="flex items-center gap-2">
          <span class="text-2xl">{room.emoji}</span>
          <h1 class="text-xl font-bold text-slate-800">{room.name}</h1>
        </div>
        <div class="bg-slate-50 p-3.5 rounded-xl flex justify-between items-center border border-slate-100">
          <span class="text-sm text-slate-500 font-medium">ルーム全体の合計支出</span>
          <span class="text-xl font-black text-indigo-600">¥{totalAmount.toLocaleString()}</span>
        </div>
      </div>

      <section class="bg-white p-5 rounded-2xl border border-slate-200/60 shadow-sm space-y-3">
        <h2 class="text-sm font-bold text-slate-400 uppercase tracking-wider">👥 メンバーの支払総額</h2>
        <div class="divide-y divide-slate-100">
          {usersWithBalance.results.map(u => (
            <div class="flex items-center justify-between py-2.5 first:pt-0 last:pb-0">
              <div class="flex items-center gap-3">
                <Avatar url={u.icon_url} name={u.name} />
                <span class="font-bold text-slate-700 text-sm">{u.name}</span>
              </div>
              <span class="font-mono font-bold text-slate-900 bg-slate-50 px-3 py-1 rounded-lg border border-slate-100">
                ¥{u.total_paid.toLocaleString()}
              </span>
            </div>
          ))}
        </div>
      </section>

      <section class="bg-white p-5 rounded-2xl border border-slate-200/60 shadow-sm space-y-3">
        <h2 class="text-sm font-bold text-slate-400 uppercase tracking-wider">💸 支払いを記録</h2>
        <form method="post" action={`/rooms/${roomId}/payments`} class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="block text-[10px] font-black text-slate-400 mb-1">支払った人</label>
              <select name="user_id" class="w-full border border-slate-200 p-2.5 rounded-xl bg-slate-50/50 text-sm font-medium outline-none" required>
                {usersWithBalance.results.map(u => <option value={u.user_id} selected={u.user_id === currentUser?.user_id}>{u.name}</option>)}
              </select>
            </div>
            <div>
              <label class="block text-[10px] font-black text-slate-400 mb-1">金額 (円)</label>
              <input type="number" name="amount" placeholder="金額" class="w-full border border-slate-200 p-2.5 rounded-xl bg-slate-50/50 font-mono text-sm outline-none" required />
            </div>
          </div>
          <div>
            <label class="block text-[10px] font-black text-slate-400 mb-1">使い道・メモ</label>
            <input name="note" placeholder="例：夜ごはんの食材、ガソリン代" class="w-full border border-slate-200 p-2.5 rounded-xl bg-slate-50/50 text-sm outline-none" />
          </div>
          <button type="submit" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-xl transition shadow-sm text-sm">
            記録する
          </button>
        </form>
      </section>

      {/* 支払い履歴（直近20件 💡） */}
      <section class="space-y-3">
        <div class="flex justify-between items-center">
          <h2 class="text-sm font-bold text-slate-400 uppercase tracking-wider">📋 最近の履歴 (20件まで)</h2>
          {totalCount > 20 && (
            <a href={`/rooms/${roomId}/payments`} class="text-xs font-bold text-indigo-600 hover:underline">
              全件見る ({totalCount}件) →
            </a>
          )}
        </div>
        <div class="space-y-2">
          {payments.results.length === 0 ? (
            <div class="bg-white rounded-2xl border p-8 text-center text-sm text-slate-400 border-dashed">
              まだ支払いの記録はありません
            </div>
          ) : (
            <>
              {payments.results.map(p => (
                <PaymentItem p={p} roomId={roomId} members={usersWithBalance.results} />
              ))}
              {totalCount > 20 && (
                <div class="pt-2 text-center">
                  <a href={`/rooms/${roomId}/payments`} class="inline-block bg-slate-200 hover:bg-slate-300 transition text-slate-700 text-xs font-bold px-4 py-2.5 rounded-xl">
                    すべての履歴を表示 ({totalCount}件)
                  </a>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </Layout>
  )
})

// 4. 全件履歴表示ページ (新規追加 💡)
app.get('/rooms/:id/payments', async (c) => {
  const roomId = c.req.param('id')
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first<Room>()
  if (!room) return c.text("Room Not Found", 404)

  // 制限なしで全件取得 💡
  const payments = await c.env.DB.prepare(`
    SELECT pay.*, prof.name, prof.icon_url FROM payments pay
    JOIN user_profiles prof ON pay.user_id = prof.user_id
    WHERE pay.room_id = ?
    ORDER BY pay.created_at DESC
  `).bind(roomId).all<Payment>()

  const members = await c.env.DB.prepare(`
    SELECT p.user_id, p.name FROM user_profiles p
    JOIN room_users ru ON p.user_id = ru.user_id
    WHERE ru.room_id = ?
  `).bind(roomId).all<{ user_id: string; name: string }>()

  return c.html(
    <Layout>
      <div class="space-y-2">
        <a href={`/rooms/${roomId}`} class="text-xs font-bold text-indigo-600 flex items-center gap-1">← ルームに戻る</a>
        <h1 class="text-xl font-bold text-slate-800">📋 すべての支払い履歴</h1>
        <p class="text-xs text-slate-500">{room.emoji} {room.name} の全精算データ ({payments.results.length}件)</p>
      </div>

      <div class="space-y-2">
        {payments.results.length === 0 ? (
          <div class="bg-white rounded-2xl border p-8 text-center text-sm text-slate-400 border-dashed">
            まだ支払いの記録はありません
          </div>
        ) : (
          payments.results.map(p => (
            <PaymentItem p={p} roomId={roomId} members={members.results} />
          ))
        )}
      </div>
    </Layout>
  )
})

// 5. 別ページ化したメンバー追加・招待ページ
app.get('/rooms/:id/users', async (c) => {
  const roomId = c.req.param('id')
  const room = await c.env.DB.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first<Room>()
  if (!room) return c.text("Room Not Found", 404)

  const users = await c.env.DB.prepare(`
    SELECT p.*, COUNT(pay.id) AS payment_count FROM user_profiles p
    JOIN room_users ru ON p.user_id = ru.user_id
    LEFT JOIN payments pay ON pay.user_id = p.user_id AND pay.room_id = ru.room_id
    WHERE ru.room_id = ?
    GROUP BY p.user_id
  `).bind(roomId).all<UserProfile & { payment_count: number }>()

  const nonMembers = await c.env.DB.prepare(`
    SELECT p.* FROM user_profiles p
    WHERE p.user_id NOT IN (SELECT user_id FROM room_users WHERE room_id = ?)
    ORDER BY p.name
  `).bind(roomId).all<UserProfile>()

  return c.html(
    <Layout>
      <div class="space-y-2">
        <a href={`/rooms/${roomId}`} class="text-xs font-bold text-indigo-600 flex items-center gap-1">← ルームに戻る</a>
        <h1 class="text-xl font-bold text-slate-800">メンバーの追加・招待</h1>
      </div>

      <div class="bg-indigo-50 p-4 rounded-2xl border border-indigo-100 space-y-2">
        <div class="text-xs font-bold text-indigo-800">🔗 メンバー招待URL</div>
        <div class="text-xs bg-white p-2.5 rounded-lg border border-indigo-200 font-mono text-slate-600 break-all select-all">
          {c.req.url.replace('/users', '')}
        </div>
        <p class="text-[11px] text-indigo-500">このURLをLINEやメッセージで送ると、他の人も同じルームに参加できます。</p>
      </div>

      {nonMembers.results.length > 0 && (
        <form method="post" action={`/rooms/${roomId}/users`} class="bg-white p-5 rounded-2xl border border-slate-200/60 shadow-sm space-y-4">
          <h2 class="text-sm font-bold text-slate-400 uppercase tracking-wider">➕ メンバーを追加する</h2>
          <div>
            <label class="block text-xs font-bold text-slate-500 mb-1">既存ユーザー</label>
            <select name="user_id" class="w-full border border-slate-200 p-3 rounded-xl bg-slate-50/50 text-sm outline-none focus:border-indigo-500" required>
              {nonMembers.results.map(u => <option value={u.user_id}>{u.name}</option>)}
            </select>
          </div>
          <button type="submit" class="w-full bg-slate-800 hover:bg-slate-900 text-white font-bold py-3 rounded-xl transition text-sm">
            メンバーを追加
          </button>
        </form>
      )}

      <section class="space-y-2">
        <h2 class="text-sm font-bold text-slate-400 uppercase tracking-wider">👥 現在のメンバー ({users.results.length}人)</h2>
        <div class="bg-white rounded-2xl border border-slate-200/60 p-3 divide-y divide-slate-100">
          {users.results.map(u => (
            <div class="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
              <div class="flex items-center gap-3 min-w-0">
                <Avatar url={u.icon_url} name={u.name} />
                <span class="font-bold text-slate-700 text-sm truncate">{u.name}</span>
              </div>
              {u.payment_count > 0 ? (
                <span class="text-[11px] text-slate-400 shrink-0">支払い記録あり</span>
              ) : (
                <form method="post" action={`/rooms/${roomId}/users/${u.user_id}/delete`} class="m-0 shrink-0">
                  <button type="submit" class="text-xs text-red-500 hover:text-red-700 bg-red-50 hover:bg-red-100 px-2.5 py-1.5 rounded-lg transition font-bold" onclick="return confirm('このメンバーを削除してよろしいですか？')">
                    削除
                  </button>
                </form>
              )}
            </div>
          ))}
        </div>
      </section>
    </Layout>
  )
})

// 6. メンバー追加ロジック（既存ユーザーをルームに追加）
app.post('/rooms/:id/users', async (c) => {
  const roomId = c.req.param('id')
  const body = await c.req.parseBody()
  const userId = str(body.user_id)

  const room = await c.env.DB.prepare("SELECT id FROM rooms WHERE id = ?").bind(roomId).first<Room>()
  if (!room) return c.text("Room Not Found", 404)

  const user = await c.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(userId).first()
  if (!user) return c.text("User Not Found", 404)

  await c.env.DB.prepare(`
    INSERT OR IGNORE INTO room_users (room_id, user_id, payments_total_amount, created_at) VALUES (?, ?, ?, ?)
  `).bind(roomId, userId, 0, new Date().toISOString()).run()

  return c.redirect(`/rooms/${roomId}/users`)
})

// 6.5. メンバー削除ロジック（支払い記録のあるメンバーは削除不可）
app.post('/rooms/:id/users/:user_id/delete', async (c) => {
  const roomId = c.req.param('id')
  const userId = c.req.param('user_id')

  const member = await c.env.DB.prepare(`
    SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?
  `).bind(roomId, userId).first()
  if (!member) return c.text("Room or User Not Found", 404)

  const paymentCount = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM payments WHERE room_id = ? AND user_id = ?
  `).bind(roomId, userId).first<{ count: number }>()
  if ((paymentCount?.count ?? 0) > 0) {
    return c.text('支払い記録のあるメンバーは削除できません。', 400)
  }

  await c.env.DB.prepare(`
    DELETE FROM room_users WHERE room_id = ? AND user_id = ?
  `).bind(roomId, userId).run()

  // 他のルームにも所属していない場合はユーザー自体も削除する
  const otherRooms = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM room_users WHERE user_id = ?
  `).bind(userId).first<{ count: number }>()
  if ((otherRooms?.count ?? 0) === 0) {
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM user_profiles WHERE user_id = ?").bind(userId),
      c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
    ])
  }

  return c.redirect(`/rooms/${roomId}/users`)
})

// 7. 決済登録ロジック
app.post('/rooms/:id/payments', async (c) => {
  const roomId = c.req.param('id')
  const body = await c.req.parseBody()
  const amountStr = str(body.amount)
  const userInRoom = await c.env.DB.prepare(`
    SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?
  `).bind(roomId, str(body.user_id)).first()

  if (!userInRoom) return c.text("Room or User Not Found", 404)
  if (!isPositiveInt(amountStr)) return c.text('金額は1以上の整数で入力してください。', 400)

  const paymentId = crypto.randomUUID()
  const now = new Date().toISOString()

  await c.env.DB.prepare(`
    INSERT INTO payments (id, room_id, user_id, amount, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(paymentId, roomId, str(body.user_id), Number(amountStr), str(body.note), now).run()

  return c.redirect(`/rooms/${roomId}`)
})

// 支払い編集
app.post('/rooms/:id/payments/:payment_id/edit', async (c) => {
  const roomId = c.req.param('id')
  const paymentId = c.req.param('payment_id')
  const body = await c.req.parseBody()
  const amountStr = str(body.amount)

  const userInRoom = await c.env.DB.prepare(`
    SELECT 1 FROM room_users WHERE room_id = ? AND user_id = ?
  `).bind(roomId, str(body.user_id)).first()
  if (!userInRoom) return c.text("Room or User Not Found", 404)
  if (!isPositiveInt(amountStr)) return c.text('金額は1以上の整数で入力してください。', 400)

  await c.env.DB.prepare(`
    UPDATE payments SET user_id = ?, amount = ?, note = ?
    WHERE id = ? AND room_id = ?
  `).bind(str(body.user_id), Number(amountStr), str(body.note), paymentId, roomId).run()

  const referer = c.req.header('referer')
  if (referer && referer.endsWith('/payments')) {
    return c.redirect(`/rooms/${roomId}/payments`)
  }
  return c.redirect(`/rooms/${roomId}`)
})

// 8. 決済削除ロジック (新規追加 💡)
app.post('/rooms/:id/payments/:payment_id/delete', async (c) => {
  const roomId = c.req.param('id')
  const paymentId = c.req.param('payment_id')

  await c.env.DB.prepare(`
    DELETE FROM payments
    WHERE id = ? AND room_id = ?
  `).bind(paymentId, roomId).run()

  // 元いた場所を特定して、適切にリダイレクトさせるためにリファラを確認（全件ページからの削除に対応）
  const referer = c.req.header('referer')
  if (referer && referer.endsWith('/payments')) {
    return c.redirect(`/rooms/${roomId}/payments`)
  }
  return c.redirect(`/rooms/${roomId}`)
})

export default app
