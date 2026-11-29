# راهنمای کانفیگ گیت‌وی (zcode2)

این فایل فقط «چه‌کار کنیم که گیت‌وی بالا بیاید و CCD به آن وصل شود» را قدم‌به‌قدم می‌گوید.
مرجع کامل کلیدها: `README.fork.md` (بخش Configuration).

> نکتهٔ مهم: گیت‌وی یک **فایل کانفیگ کامل** می‌خواند (همان `config.yaml` فورک)، نه فقط بخش
> `gateway:`. بنابراین باید `server:`، `provider:` و `identity:` هم در همان فایل معتبر باشند.

---

## ۱) پیش‌نیازها

| لازم | چرا |
|---|---|
| باینری یا سورس | `zcode-proxy-linux-x64` از ریلیز v4.10.0، یا `bun run src/index.ts` |
| یک پروکسی **SOCKS5 بدون یوزر/پس** | گیت‌وی فقط از این مسیر به Z.AI می‌رسد؛ اگر نباشد بالا نمی‌آید (fail-closed) |
| حافظهٔ اعتبارنامه | متغیر `ZCODE_PROXY_CREDENTIAL_SECRET` — **همان seed**ی که حساب‌ها با آن رمز شده‌اند |

بدون SOCKS5 گیت‌وی عمداً استارت نمی‌شود: `gateway.egress.socks5` اجباری است.

---

## ۱.۵) اولین اجرا (بدون کانفیگ دستی)

اگر **کنار باینری** `config.yaml` نباشد (از هر مسیری که اجرا کنید)، اولین بار که `gateway` را
اجرا کنید خودش می‌سازد. اگر یک `config.yaml` فورک بدون بخش `gateway:` موجود باشد، همان بخش
به آن اضافه می‌شود، نه اینکه خطا بدهد:

```
config.yaml            # پیش‌فرض‌ها: 0.0.0.0:601، توکن تصادفی، پروکسی پیش‌فرض
ssl/                   # fullchain.pem + privkey.pem را اینجا بگذارید → TLS خودکار روشن می‌شود
sessions/              # هر <name>.json یک اکانت است
data/                  # استور حساب‌ها
gateway-errors.log     # خطاها/هشدارها برای عیب‌یابی
```

توکن Bearer تولیدشده یک‌بار چاپ می‌شود؛ همان را در CCD به‌عنوان کلید بگذارید (یا در
`config.yaml` → `access.tokens` ببینید). اگر `ssl/` خالی باشد TLS خاموش است.

## ۲) فایل کانفیگ

بخش `gateway:` را داخل `config.yaml` خودتان بگذارید. حداقلِ کارا:

```yaml
server: { port: 8080, host: "127.0.0.1" }   # سرور خود فورک؛ با گیت‌وی فرق دارد
provider: zai
identity: { deviceMid: "" }

gateway:
  enabled: true
  server:
    bind: ["0.0.0.0"]        # روی LAN گوش می‌دهد
    port: 601                # پورت پیش‌فرض (privileged: systemd یا پورت بالا)
  access:
    allowCidrs: ["127.0.0.1/32", "::1/128", "192.168.0.0/16", "10.0.0.0/8"]
    tokens: []               # اگر پر شود، همهٔ مسیرها به‌جز /v1/models و healthz توکن می‌خواهند
  egress:
    socks5: "socks5h://127.0.0.1:1080"   # اجباری، no-auth
  models:
    aliases:
      claude-opus-5-5: glm-5.3-flash
      claude-sonnet-5-5: glm-5.3-flash
      "claude-*": glm-5.3-flash
    default: glm-5.3-flash
  scheduler:
    perAccountCap: 3
    queue: { maxLength: 200, timeoutMs: 300000, keepaliveMs: 5000 }
  accounts:
    root: ./data             # مسیر ذخیرهٔ حساب‌ها؛ زیر systemd باید /var/lib/zcode-gateway باشد
```

اگر می‌خواهید روی دامنه با TLS باشد:

```yaml
gateway:
  server:
    domain: gw.example.com
  tls:
    certFile: /etc/zcode-gateway/fullchain.pem
    keyFile: /etc/zcode-gateway/privkey.pem
    minVersion: "1.2"
```

---

## ۲.۵) لاگین اکانت (چهار دستور معادل)

```bash
zcode-proxy gateway login <name>     # ✅ ساده‌ترین
zcode-proxy gateway auth  <name>
zcode-proxy gateway add   <name>
zcode-proxy gateway accounts add <name>
```

اجرای دوبارهٔ `add <name>` روی نام موجود = **لاگین مجدد**: اعتبارنامهٔ جدید جای قدیمی را
می‌گیرد، فایل سشن بازنویسی می‌شود، و اکانت از وضعیت `auth_failed`/`exhausted` آزاد می‌شود.
بدون `--no-login` هر چهار دستور لاگین واقعی Z.AI را انجام می‌دهند.

### پروکسی جدا برای هر اکانت (پاسخ به سؤال)

بله، لازم است: سقف نرخ Z.AI به **IP خروجی** گره می‌خورد. اگر همهٔ اکانت‌ها از یک پروکسی
بیرون بروند، عملاً یک IP مشترک دارند. پس برای هر اکانت یک پورت از رنج ۹۰۱–۹۰۹ بدهید:

```bash
zcode-proxy gateway accounts add ali --socks5 socks5h://192.168.7.7:901
zcode-proxy gateway accounts add reza --socks5 socks5h://192.168.7.7:902
# تغییر بعدی:
zcode-proxy gateway accounts socks5 ali socks5h://192.168.7.7:905
zcode-proxy gateway accounts socks5 ali --clear
```

داشبورد برای هر اکانت `via <host:port>` نشان می‌دهد. اکانت بدون پروکسی اختصاصی از
`gateway.egress.socks5` استفاده می‌کند.

## ۲.۶) چند حساب، اعتبار و اولویت

```bash
# افزودن اکانت با نام (لاگین خودکار + ساخت sessions/<name>.json)
zcode-proxy gateway accounts add ali --priority 5

# یا فقط ثبت نام و بعداً چسباندن اعتبارنامه
zcode-proxy gateway accounts add reza --no-login
zcode-proxy gateway accounts import reza /path/to/cred.json

zcode-proxy gateway accounts list              # نام، وضعیت، اعتبار
zcode-proxy gateway accounts release reza      # بازگرداندن اکانت exhausted به چرخه
```

- نام فقط `a-z`، `0-9` و `_` (۱ تا ۶۴ کاراکتر).
- اعتبار هر حساب هر **۳ دقیقه** (یا پس از **۲ میلیون توکن**) از طریق پروکسی رفرش می‌شود.
- اولویت انتخاب: بیشترین اعتبار باقی‌مانده → در نبود اعتبار، `priority` بالاتر → تقسیم
  متوازن. سقف ۳ درخواست هم‌زمان همیشه مقدم بر اعتبار است.
- اکانتی که اعتبارش تمام شود به لیست انتظار می‌رود و فقط با `release` یا برگشت اعتبار
  دوباره وارد می‌شود.

## ۳) حساب‌ها (مهم‌ترین قدم عملی)

یک حساب Z.AI کافی است؛ برای چند حساب، هر کدام را جدا لاگین کنید و به استور اضافه کنید:

```bash
export ZCODE_PROXY_CREDENTIAL_SECRET='...'     # همان seed

# ۱. لاگین با فلوی خود فورک (فایل ~/.zcode-proxy/credentials.json را می‌نویسد)
bun run src/index.ts auth login zai
cp ~/.zcode-proxy/credentials.json /tmp/acc2.json

# ۲. ساخت حساب در استور گیت‌وی و چسباندن اعتبارنامه
bun run src/index.ts gateway accounts add acc2
bun run src/index.ts gateway accounts import acc2 /tmp/acc2.json
rm /tmp/acc2.json

# ۳. دیدن وضعیت
bun run src/index.ts gateway accounts list
```

خروجی `list` مثل `86c55770ec17  enabled   active       one` است (id، فعال بودن، حالت، برچسب).

- اولین استارت گیت‌وی، اگر استور خالی باشد، `~/.zcode-proxy/credentials.json` را **بدون حذف فایل
  اصلی** به‌عنوان حساب ۱ وارد می‌کند.
- `import` هم JSON سادهٔ `{accessToken}`/`{jwt}` را می‌پذیرد و هم بلاب رمزشدهٔ `{encrypted}` را
  (با `ZCODE_PROXY_CREDENTIAL_SECRET` رمزگشایی و دوباره رمز می‌شود).
- `enable` / `disable` / `remove` بدون ری‌استارت گیت‌وی اثر می‌کنند.
- اگر حساب `auth_failed` شد، دوباره لاگین و `import` کنید؛ قفل پاک می‌شود.

---

## ۴) اجرا

```bash
# سورس
bun run src/index.ts gateway config.yaml
bun run src/index.ts gateway --tui config.yaml   # داشبورد زنده

# باینری (همان چیزی که systemd اجرا می‌کند)
ZCODE_PROXY_CREDENTIAL_SECRET='...' ./zcode-proxy-linux-x64 gateway /etc/zcode-gateway/config.yaml
```

خروجی موفق: `[gateway] listening on 0.0.0.0:601 (tls off)`.

⚠️ `serve` گیت‌وی را بالا **نمی‌آورد** — فقط داشبورد خود فورک را. برای گیت‌وی همیشه
زیرفرمان `gateway` را بزنید.

### systemd (توصیه‌شده برای ۶۰۱)

`deploy/zcode-gateway.service` آماده است و از `CAP_NET_BIND_SERVICE` استفاده می‌کند تا با کاربر
غیر-root پورت ۶۰۱ را بگیرد. خلاصهٔ نصب در `deploy/README.md`:

```bash
sudo install -m 0755 zcode-proxy-linux-x64 /opt/zcode-gateway/gateway
sudo install -d -m 0750 -o gateway -g gateway /etc/zcode-gateway
sudo install -m 0640 -o root -g gateway config.yaml /etc/zcode-gateway/config.yaml
sudo install -d -m 0700 -o gateway -g gateway /var/lib/zcode-gateway/accounts
sudo install -m 0644 deploy/zcode-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now zcode-gateway
```

در فایل کانفیگِ سرویس، `gateway.accounts.root` را `/var/lib/zcode-gateway` بگذارید (یونیت فقط
اینجا اجازهٔ نوشتن دارد). فایل `/etc/zcode-gateway/env` (۰۶۰۰) را برای
`ZCODE_PROXY_CREDENTIAL_SECRET` و اختیاری `ZCODE_GATEWAY_TOKEN` بسازید و `EnvironmentFile` را
از کامنت خارج کنید. حساب‌ها را هم با `sudo -u gateway ... gateway accounts ...` بسازید تا مالکیت
فایل‌ها درست بماند.

---

## ۵) وصل کردن Claude Code Desktop

در CCD این‌ها را ست کنید:

| تنظیم | مقدار |
|---|---|
| `ANTHROPIC_BASE_URL` | `https://gw.example.com:601` (با TLS) یا `http://<LAN-IP>:601` |
| API key | اگر `access.tokens` پر است، همان توکن (به‌صورت `Authorization: Bearer …` یا هدر `x-api-key`)؛ وگرنه هر مقدار |
| Model | یکی از aliasها، مثلاً `claude-opus-5-5` |

همهٔ aliasها به `glm-5.3-flash` نگاشت می‌شوند؛ id ناشناس هم به `models.default` می‌افتد.

توجه: هدر توکن بسته به مسیر فرق دارد —
مسیرهای `/v1/*` توکن را از `Authorization: Bearer` یا `x-api-key` می‌خوانند، ولی
`/gateway/status` هدر `x-gateway-token` می‌خواهد. اگر `access.tokens` پر باشد، `/gateway/status`
**هر دو** هدر را می‌خواهد (اول گیت سراسری `Authorization`، بعد گیت وضعیت `x-gateway-token`)؛
اگر `tokens` خالی و `ZCODE_GATEWAY_TOKEN` ست باشد، فقط `x-gateway-token` کافی است.
`/v1/models`، `/healthz` و `/readyz` همیشه باز هستند (برای بوت CCD).

هر توکن در `access.tokens` باید **حداقل ۱۶ کاراکتر** باشد، وگرنه کانفیگ رد می‌شود.

---

## ۶) تست سالم بودن

```bash
curl -s http://127.0.0.1:601/v1/models | head -c 200
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:601/healthz     # 200
curl -s -H "x-gateway-token: $TOKEN" http://127.0.0.1:601/gateway/status  # فقط از loopback
```

یک پیام واقعی:

```bash
curl -s -X POST http://127.0.0.1:601/v1/messages \
  -H 'content-type: application/json' \
  -d '{"model":"claude-opus-5-5","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}'
```

---

## ۷) عیب‌یابی

| نشانه | علت / راه‌حل |
|---|---|
| `egress… required` | `gateway.egress.socks5` نیست؛ گیت‌وی بدون پروکسی عمداً بالا نمی‌آید. |
| CCD پاسخ **502** می‌گیرد | پروکسی SOCKS5 در دسترس نیست؛ fail-closed. پروکسی را چک کنید. |
| CCD پاسخ **401** می‌گیرد | `access.tokens` پر است ولی CCD توکن نمی‌فرستد. |
| `EACCES` روی پورت ۶۰۱ | پورت privileged است؛ از یونیت systemd (CAP_NET_BIND_SERVICE) یا پورت بالاتر استفاده کنید. |
| حساب `auth_failed` | دوباره لاگین و `gateway accounts import <id> <cred.json>`؛ قفل پاک می‌شود. |
| تغییر کانفیگ/سرت اعمال نمی‌شود | hot-reload پیاده نشده (G-14)؛ سرویس را ری‌استارت کنید. |
| پیام `no enabled gateway: section` | نسخهٔ قدیمی بود؛ اکنون بخش `gateway:` خودکار اضافه می‌شود. با `gateway --help` راهنما را ببینید. |
| پیام `config file not found` | مسیر صریح غلط است؛ بدون مسیر اجرا کنید تا `config.yaml` کنار باینری استفاده/ساخته شود. |
| داشبورد TUI چیزی نشان نمی‌دهد | `--tui` را صریح بدهید؛ روی TTY خودکار روشن است، `--no-tui` خاموشش می‌کند. |
| 429 از سمت Z.AI | حساب به‌طور خودکار `cooling` می‌شود و درخواست (قبل از اولین بایت) به حساب دیگر failover می‌شود؛ اگر حساب دیگری نباشد همان 429 به CCD برمی‌گردد. |

---

## ۸) نکات امنیتی

- فقط SOCKS5؛ DNS برای نام upstream در خود پروکسی حل می‌شود (بدون نشت).
- `allowCidrs` روی آدرس سوکت کلاینت چک می‌شود، نه هدرهای forwarded.
- توکن‌ها و اعتبارنامه‌ها هرگز لاگ/TUI نمی‌شوند؛ استور ۰۶۰۰/۰۷۰۰ و atomic است.
- ریسک شرایط استفاده: پخش بار روی چند حساب مصرفی ممکن است خلاف شرایط سرویس‌دهنده باشد؛
  تصمیمش با شماست و گیت‌وی هیچ مکانیزم دور زدن چالش اضافه نمی‌کند (R-13).
