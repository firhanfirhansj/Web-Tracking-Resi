// ====================================================================
// api/_lib/aiExtract.ts
// ====================================================================
// Service untuk ekstrak data resi dari gambar via KiosAPI.
//
// Alur multi-model (Ekspor Data Resi):
//   1. Klien memproses gambar SATU PER SATU agar tidak menabrak rate limit.
//   2. Tiap gambar dikirim dengan satu model. Kalau gagal, model berikutnya
//      dicoba pada request baru — jadi tiap model punya waktu penuh dan
//      serverless tidak kehabisan waktu.
//   3. Gambar yang berhasil langsung selesai (tidak dikirim ke model lain).
//   4. Endpoint tetap mendukung rantai model sekaligus (tanpa field `model`)
//      untuk kompatibilitas, tetapi alur utama web memakai satu model/request.
//   5. Model dibaca dari env KIOSAPI_MODELS (atau daftar default di bawah).
//
// Format vision WAJIB: content = [{ type: "text" }, { type: "image_url" }]
// (format lama `images: [...]` + `format: "json"` adalah format Ollama,
//  TIDAK dikenali KiosAPI dan selalu ditolak)
//
// Env var:
//   - KIOSAPI_API_KEY   (wajib)
//   - KIOSAPI_BASE_URL  (default: https://kiosapi.com)
//   - KIOSAPI_MODELS    (opsional, rantai model dipisah koma; default 5 model
//                        vision yang tersedia di akun KiosAPI — lihat model.txt)
// ====================================================================

export interface ExtractedResi {
  filename: string;
  ok: boolean;
  data?: {
    pengirim: string | null;
    penerima: string | null;
    tujuan: string | null;
    tanggalKirim: string | null;
    noResi: string | null;
    alamat: string | null;
    harga: number | null;
    loadKg: number | null;
    jumlahBarang: number | null;
    ekspedisi: string | null;
    asuransi: number | null;
  };
  raw?: string;
  error?: string;
  /** Model KiosAPI yang berhasil membaca gambar ini. */
  model?: string;
  /** Model yang sudah dicoba untuk gambar ini, berurutan. */
  modelsTried?: string[];
  /** True kalau kegagalan bersifat fatal (API key ditolak) → rantai model dihentikan. */
  fatal?: boolean;
  /** Saran jeda dari server (header Retry-After) sebelum mencoba lagi. */
  retryAfterMs?: number;
}

/** Statistik satu tahap model di dalam satu batch. */
export interface ModelStageStat {
  model: string;
  /** Jumlah gambar yang masuk ke tahap model ini. */
  attempted: number;
  /** Jumlah gambar yang berhasil dibaca model ini. */
  succeeded: number;
  /** Jumlah gambar yang gagal dan dilanjutkan ke model berikutnya. */
  continued: number;
}

export interface BatchExtractResult {
  results: ExtractedResi[];
  /** Rantai model yang dipakai, berurutan. */
  models: string[];
  modelStats: ModelStageStat[];
}

export const KIOSAPI_BASE_URL = 'https://kiosapi.com';

/**
 * Rantai model default — model vision yang tersedia di KiosAPI (model.txt).
 * Urutan = prioritas. Model pertama dicoba dulu; gambar yang gagal
 * dilanjutkan ke model berikutnya.
 */
export const KIOSAPI_DEFAULT_MODELS = [
  'glm-5.3-flash-free',
  'deepseek-v4.1-flash-free',
  'minimax-m3.1-flash-free',
  'mistral-large-4',
  'step-5-preview'
];

export const KIOSAPI_DEFAULT_MODEL = KIOSAPI_DEFAULT_MODELS[0];

/**
 * Samakan format base URL. Dokumentasi KiosAPI memakai dua gaya:
 *   - host saja          : https://kiosapi.com
 *   - base OpenAI lengkap: https://kiosapi.com/v1
 * Keduanya diterima di sini, lalu endpoint dibentuk sebagai `${base}/v1/...`.
 * Ini mencegah URL ganda `/v1/v1/chat/completions`.
 */
export function normalizeKiosapiBaseUrl(raw?: string): string {
  const value = (raw || KIOSAPI_BASE_URL).trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  return value || KIOSAPI_BASE_URL;
}

function isPlaceholderKey(value: string): boolean {
  if (!value) return true;
  const v = value.toLowerCase();
  return (
    v === 'your_kiosapi_api_key_here' ||
    v === 'sk-xxx' ||
    v.startsWith('your_') ||
    v.startsWith('replace_') ||
    v.startsWith('change_me')
  );
}

export function hasUsableKiosapiKey(apiKey?: string): boolean {
  const key = (apiKey ?? process.env.KIOSAPI_API_KEY ?? '').trim();
  return Boolean(key) && !isPlaceholderKey(key);
}

export interface KiosapiRuntimeConfig {
  apiKey: string;
  baseUrl: string;
  /** Model pertama di rantai (kompatibilitas field lama). */
  model: string;
  /** Rantai model lengkap, berurutan. */
  models: string[];
  /** Model kedua dan seterusnya (kompatibilitas field lama). */
  fallbackModels: string[];
}

/** Pecah daftar model dari env (dukung pemisah koma maupun newline). */
function parseModelList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]+/)
    .map((m) => m.trim())
    .filter(Boolean);
}

/** Buang model duplikat sambil mempertahankan urutan prioritas. */
function uniqueModels(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const model of list) {
    const key = model.toLowerCase();
    if (!model || seen.has(key)) continue;
    seen.add(key);
    out.push(model);
  }
  return out;
}

/** Baca konfigurasi KiosAPI dari environment (tanpa throw). */
export function getKiosapiRuntimeConfig(): KiosapiRuntimeConfig {
  const apiKey = (process.env.KIOSAPI_API_KEY || '').trim();
  const baseUrl = normalizeKiosapiBaseUrl(process.env.KIOSAPI_BASE_URL);

  const configured = uniqueModels(parseModelList(process.env.KIOSAPI_MODELS));
  const models = configured.length > 0 ? configured : [...KIOSAPI_DEFAULT_MODELS];

  return {
    apiKey,
    baseUrl,
    model: models[0],
    models,
    fallbackModels: models.slice(1)
  };
}

/** Konfigurasi untuk request; lempar error yang jelas kalau key belum ada. */
function getKiosapiConfig(): KiosapiRuntimeConfig {
  const config = getKiosapiRuntimeConfig();
  if (!hasUsableKiosapiKey(config.apiKey)) {
    throw new Error(
      'KIOSAPI_API_KEY tidak ditemukan di environment variable.\n\n' +
        'Langkah setup:\n' +
        '1. Daftar di https://kiosapi.com\n' +
        '2. Buat API key di Console -> Tokens, pilih group yang sesuai model\n' +
        '3. Set KIOSAPI_API_KEY di environment (Vercel: Settings > Environment Variables, lokal: .env.local)\n' +
        '4. Deploy ulang aplikasi\n\n' +
        'Rantai model default: ' + KIOSAPI_DEFAULT_MODELS.join(' -> ') +
        ' (bisa diganti lewat KIOSAPI_MODELS).'
    );
  }
  return config;
}

/** Tolerant JSON parser — handles model output yang disertai teks/markdown. */
function tryParseJson(text: string): any | null {
  if (!text) return null;
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(cleaned.slice(first, last + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function normalizeKeys(input: any): ExtractedResi['data'] {
  if (!input || typeof input !== 'object') {
    return {
      pengirim: null,
      penerima: null,
      tujuan: null,
      tanggalKirim: null,
      noResi: null,
      alamat: null,
      harga: null,
      loadKg: null,
      jumlahBarang: null,
      ekspedisi: null,
      asuransi: null
    };
  }
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      if (input[k] != null && input[k] !== '') return input[k];
    }
    return null;
  };
  const num = (v: any): number | null => {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;

    // Format Indonesia: "Rp 25.000" = 25000, "1,5" = 1.5.
    let s = String(v).trim().replace(/[^0-9.,-]/g, '');
    if (!s) return null;

    const hasDot = s.includes('.');
    const hasComma = s.includes(',');
    if (hasDot && hasComma) {
      // Separator terakhir adalah desimal.
      if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
        s = s.replace(/\./g, '').replace(',', '.');
      } else {
        s = s.replace(/,/g, '');
      }
    } else if (hasComma) {
      s = s.replace(',', '.');
    } else if (hasDot) {
      const parts = s.split('.');
      const last = parts[parts.length - 1];
      // "25.000" / "1.234.567" = pemisah ribuan, bukan desimal.
      if (parts.length > 2 || last.length === 3) s = parts.join('');
    }

    const n = parseFloat(s);
    return isNaN(n) ? null : n;
  };
  return {
    pengirim: pick('pengirim', 'shipper', 'nama_pengirim') as any,
    penerima: pick('penerima', 'consignee', 'receiver', 'nama_penerima') as any,
    tujuan: pick('tujuan', 'destination_city', 'kota_tujuan', 'city', 'kabupaten', 'kota') as any,
    tanggalKirim: pick('tanggalKirim', 'tanggal_kirim', 'tgl_kirim', 'tanggal', 'date') as any,
    noResi: pick('noResi', 'no_resi', 'resi', 'awb', 'nomor_resi') as any,
    alamat: pick('alamat', 'address', 'alamat_penerima', 'destination') as any,
    harga: num(pick('harga', 'ongkir', 'biaya', 'tarif', 'price')),
    loadKg: num(pick('loadKg', 'load_kg', 'berat', 'weight', 'kg')),
    jumlahBarang: num(pick('jumlahBarang', 'jumlah_barang', 'qty', 'jumlah', 'pieces', 'koli')),
    ekspedisi: pick('ekspedisi', 'courier', 'kurir') as any,
    asuransi: num(pick('asuransi', 'insurance', 'nilai_asuransi'))
  };
}

// --------------------------------------------------------------------
// Batas waktu
// --------------------------------------------------------------------
// Satu request serverless Vercel dibatasi maxDuration 60 detik (vercel.json).
// Klien mengirim SATU foto dengan SATU model per request, sehingga model
// mendapat waktu penuh ±42 detik (bukan 8 detik seperti versi lama).
// Model berikutnya dicoba lewat request baru oleh klien, bukan di dalam
// request yang sama — ini yang membuat fallback 5 model tetap muat di Vercel.
const MODEL_MAX_ATTEMPTS = 1;
const REQUEST_TIMEOUT_MS = 42_000;
const MODEL_DEADLINE_MS = 42_000;
const BATCH_DEADLINE_MS = 50_000;
const MIN_ATTEMPT_TIME_MS = 2_000;
const MAX_RETRY_DELAY_MS = 6_000;
const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Nilai mentah Retry-After (ms) untuk diteruskan ke klien. */
function getRetryAfterMs(res: Response | null): number | undefined {
  const header = res?.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/** Delay dari header Retry-After, atau backoff 1s/2s + jitter. */
function getRetryDelayMs(res: Response | null, attempt: number): number {
  const header = res?.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) {
      return Math.min(Math.max(0, seconds * 1000), MAX_RETRY_DELAY_MS);
    }
    const date = Date.parse(header);
    if (!Number.isNaN(date)) {
      return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_DELAY_MS);
    }
  }
  const backoff = 1000 * 2 ** attempt + Math.floor(Math.random() * 400);
  return Math.min(backoff, MAX_RETRY_DELAY_MS);
}

function describeHttpError(status: number, body: string, model: string): string {
  const detail = body.replace(/\s+/g, ' ').trim().slice(0, 240);
  if (status === 429) {
    return `Rate limit/kuota KiosAPI (HTTP 429, model ${model}). Group gratis berbagi kapasitas; coba lagi beberapa saat atau cek quota di dashboard KiosAPI.` +
      (detail ? ` Detail: ${detail}` : '');
  }
  if (status === 401 || status === 403) {
    return `KiosAPI menolak API key (HTTP ${status}, model ${model}). Periksa KIOSAPI_API_KEY dan group token.` +
      (detail ? ` Detail: ${detail}` : '');
  }
  if (status === 404 || status === 400 || status === 422) {
    return `Model ${model} tidak tersedia / tidak mendukung gambar (HTTP ${status}).` +
      (detail ? ` Detail: ${detail}` : '');
  }
  return `KiosAPI HTTP ${status} (model ${model}): ${detail || 'tanpa pesan'}`;
}

const SYSTEM_PROMPT =
  'Kamu adalah AI OCR data resi pengiriman Indonesia yang sangat teliti. ' +
  'Gambar bisa berupa label cetak, struk thermal, tulisan tangan, atau screenshot aplikasi ekspedisi. ' +
  'Baca teks sekecil mungkin, termasuk nama pengirim/penerima dan angka ongkir. ' +
  'Jawab HANYA dengan satu objek JSON valid, tanpa markdown dan tanpa penjelasan.';

const USER_PROMPT = `Baca gambar resi ini dan ekstrak datanya.

Balas dengan JSON persis berstruktur ini:
{
  "ekspedisi": "nama kurir, mis. JNE / J&T / SiCepat / J&T Cargo",
  "pengirim": "nama pengirim / shipper",
  "penerima": "nama penerima / consignee",
  "tujuan": "kota/kabupaten tujuan",
  "tanggalKirim": "tanggal kirim (YYYY-MM-DD atau teks apa adanya)",
  "noResi": "nomor resi / AWB",
  "alamat": "alamat lengkap penerima",
  "harga": 0,
  "loadKg": 0,
  "jumlahBarang": 0,
  "asuransi": 0
}

Aturan:
- Jika field tidak ada atau tidak terbaca, isi null. Jangan mengarang.
- harga, loadKg, jumlahBarang, dan asuransi harus angka murni tanpa titik, koma, atau "Rp".
- loadKg dalam kilogram (boleh desimal).
- noResi tanpa spasi.
- Abaikan teks dekoratif dan angka barcode yang bukan nomor resi.
- Prioritaskan nama pengirim, nama penerima, nomor resi, alamat, dan ongkir.

Hint awalan noResi (pakai untuk mengoreksi hasil OCR yang terpotong):
- MEX: diawali "10238"
- Lion: diawali "11LP"
- J&T Cargo: diawali "2016"
- Herona: diawali "BKSA"
- CMC: diawali "103"
- Indah Cargo: diawali "BKS1CS"
Jika tidak cocok dengan hint mana pun, tulis nomor resi apa adanya.`;

/** Bagian gambar untuk format vision OpenAI-compatible. */
function buildImagePart(imageBase64: string, mimeType: string) {
  const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '');
  return {
    type: 'image_url' as const,
    image_url: {
      url: `data:${mimeType || 'image/jpeg'};base64,${cleanBase64}`
    }
  };
}

/** Ambil teks dari message.content yang bisa string, array parts, atau object. */
function contentToText(content: any): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    return JSON.stringify(content);
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export interface ExtractResiOptions {
  /** Batasi ke satu model saja (dipakai pipeline batch bertahap). */
  model?: string;
  /** Rantai model kalau `model` tidak diisi. */
  models?: string[];
  /** Jumlah percobaan per model (default 1; retry diatur klien). */
  attempts?: number;
  /** Batas waktu satu model untuk satu gambar (default 42 detik). */
  deadlineMs?: number;
}

/**
 * Ekstrak satu gambar dengan SATU model (kalau options.model diisi) atau
 * mencoba seluruh rantai model secara berurutan (fallback per gambar).
 */
export async function extractResiFromImage(
  filename: string,
  imageBase64: string,
  mimeType: string = 'image/jpeg',
  options: ExtractResiOptions = {}
): Promise<ExtractedResi> {
  const { apiKey, baseUrl, models: chain } = getKiosapiConfig();

  const modelsToTry = uniqueModels(
    options.model ? [options.model] : options.models && options.models.length > 0 ? options.models : chain
  );
  const imagePart = buildImagePart(imageBase64, mimeType);
  const attempts = Math.max(1, options.attempts ?? MODEL_MAX_ATTEMPTS);
  const modelDeadlineMs = Math.max(MIN_ATTEMPT_TIME_MS, options.deadlineMs ?? MODEL_DEADLINE_MS);

  const modelsTried: string[] = [];
  let lastError = '';
  let lastRetryAfterMs: number | undefined;

  for (const tryModel of modelsToTry) {
    modelsTried.push(tryModel);
    const deadline = Date.now() + modelDeadlineMs;

    for (let attempt = 0; attempt < attempts; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_ATTEMPT_TIME_MS) {
        lastError = `Waktu habis saat memproses ${filename} (model ${tryModel}).`;
        break;
      }

      try {
        const res = await fetch(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`
          },
          signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining)),
          body: JSON.stringify({
            model: tryModel,
            messages: [
              { role: 'system', content: SYSTEM_PROMPT },
              {
                role: 'user',
                content: [{ type: 'text', text: USER_PROMPT }, imagePart]
              }
            ],
            temperature: 0,
            max_tokens: 1024,
            stream: false
          })
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          lastError = describeHttpError(res.status, errText, tryModel);
          if (res.status === 429) lastRetryAfterMs = getRetryAfterMs(res);

          // API key ditolak → semua model pada key ini juga akan ditolak.
          if (res.status === 401 || res.status === 403) {
            return {
              filename,
              ok: false,
              error: lastError,
              modelsTried,
              fatal: true,
              retryAfterMs: lastRetryAfterMs
            };
          }

          if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < attempts - 1) {
            const delay = getRetryDelayMs(res, attempt);
            if (Date.now() + delay + MIN_ATTEMPT_TIME_MS < deadline) {
              await sleep(delay);
              continue;
            }
          }
          // Gagal model ini → lanjut ke model berikutnya.
          break;
        }

        const json = await res.json().catch(() => ({} as any));
        const apiError = json?.error;
        if (apiError) {
          lastError = `KiosAPI error (${tryModel}): ${apiError?.message || JSON.stringify(apiError)}`;
          if (/rate.?limit|too many|quota/i.test(lastError) && attempt < attempts - 1) {
            const delay = getRetryDelayMs(res, attempt);
            if (Date.now() + delay + MIN_ATTEMPT_TIME_MS < deadline) {
              await sleep(delay);
              continue;
            }
          }
          break;
        }

        const content = contentToText(json?.choices?.[0]?.message?.content ?? json?.response);
        const parsed = tryParseJson(content);
        if (!parsed) {
          lastError = `Model ${tryModel} tidak mengembalikan JSON valid.`;
          break;
        }

        const data = normalizeKeys(parsed);
        // JSON valid tapi SEMUA field kosong = model gagal membaca gambar.
        // Perlakukan sebagai gagal supaya gambar dilanjutkan ke model berikutnya,
        // bukan masuk ke ekspor sebagai baris kosong.
        const readable = Boolean(
          data?.noResi ||
            data?.pengirim ||
            data?.penerima ||
            data?.alamat ||
            data?.ekspedisi ||
            data?.tujuan ||
            data?.tanggalKirim ||
            data?.harga != null ||
            data?.loadKg != null ||
            data?.jumlahBarang != null ||
            data?.asuransi != null
        );
        if (!readable) {
          lastError = `Model ${tryModel} tidak berhasil membaca data apa pun dari gambar.`;
          break;
        }

        return {
          filename,
          ok: true,
          data,
          model: tryModel,
          modelsTried
        };
      } catch (e: any) {
        const isTimeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
        lastError = isTimeout
          ? `Model ${tryModel} timeout setelah ${Math.round(Math.min(REQUEST_TIMEOUT_MS, remaining) / 1000)} detik.`
          : `${tryModel}: ${e?.message || 'Gagal memanggil KiosAPI'}`;

        // Error jaringan sesaat: ulangi kalau masih ada waktu.
        if (attempt < attempts - 1) {
          const delay = getRetryDelayMs(null, attempt);
          if (Date.now() + delay + MIN_ATTEMPT_TIME_MS < deadline) {
            await sleep(delay);
            continue;
          }
        }
        break;
      }
    }
  }

  return {
    filename,
    ok: false,
    error: lastError || 'Semua model KiosAPI gagal memproses gambar.',
    modelsTried,
    retryAfterMs: lastRetryAfterMs
  };
}

/**
 * Proses batch secara bertahap per model:
 *   Tahap 1 (model pertama) → semua gambar.
 *   Tahap 2 (model kedua)   → hanya gambar yang GAGAL di tahap 1.
 *   ...dan seterusnya sampai rantai model habis.
 *
 * Hasil akhir selalu urut sesuai `items`.
 */
export async function extractResiBatchKiosapi(
  items: { filename: string; base64: string; mimeType?: string }[],
  concurrency: number = 1,
  modelsOverride?: string[]
): Promise<BatchExtractResult> {
  const { models: configuredModels } = getKiosapiConfig();
  const models =
    modelsOverride && modelsOverride.length > 0
      ? uniqueModels(modelsOverride)
      : configuredModels;
  const safeConcurrency = Math.max(1, Math.min(4, Math.floor(concurrency) || 1));

  const results: (ExtractedResi | undefined)[] = new Array(items.length).fill(undefined);
  const triedModels: string[][] = items.map(() => []);
  const lastErrorPerItem: string[] = items.map(() => '');
  const lastRetryAfterPerItem: (number | undefined)[] = items.map(() => undefined);
  const modelStats: ModelStageStat[] = [];

  let pending = items.map((_, index) => index);
  let fatalError = '';
  const batchDeadline = Date.now() + BATCH_DEADLINE_MS;

  for (const model of models) {
    if (pending.length === 0 || fatalError) break;
    if (Date.now() + MIN_ATTEMPT_TIME_MS >= batchDeadline) break;

    const stat: ModelStageStat = {
      model,
      attempted: pending.length,
      succeeded: 0,
      continued: 0
    };
    const nextPending: number[] = [];

    for (let i = 0; i < pending.length; i += safeConcurrency) {
      const slice = pending.slice(i, i + safeConcurrency);
      const chunk = await Promise.all(
        slice.map(async (index) => {
          const item = items[index];
          const remainingBudget = batchDeadline - Date.now();
          const deadlineMs = Math.max(
            MIN_ATTEMPT_TIME_MS,
            Math.min(MODEL_DEADLINE_MS, remainingBudget)
          );
          const result = await extractResiFromImage(
            item.filename,
            item.base64,
            item.mimeType || 'image/jpeg',
            { model, deadlineMs, attempts: 1 }
          );
          return { index, result };
        })
      );

      for (const { index, result } of chunk) {
        if (result.ok) {
          results[index] = { ...result, modelsTried: [...triedModels[index], model] };
          stat.succeeded++;
        } else {
          triedModels[index].push(model);
          lastErrorPerItem[index] = result.error || '';
          lastRetryAfterPerItem[index] = result.retryAfterMs;
          if (result.fatal) fatalError = result.error || 'API key KiosAPI ditolak.';
          nextPending.push(index);
        }
      }
    }

    stat.continued = nextPending.length;
    modelStats.push(stat);
    pending = nextPending;
  }

  for (const index of pending) {
    results[index] = {
      filename: items[index].filename,
      ok: false,
      error:
        fatalError ||
        lastErrorPerItem[index] ||
        'Semua model KiosAPI gagal membaca gambar ini.',
      modelsTried: triedModels[index],
      retryAfterMs: lastRetryAfterPerItem[index]
    };
  }

  return {
    results: results.map(
      (result, index): ExtractedResi =>
        result || {
          filename: items[index].filename,
          ok: false,
          error: 'Tidak diproses.',
          modelsTried: triedModels[index],
          retryAfterMs: lastRetryAfterPerItem[index]
        }
    ),
    models,
    modelStats
  };
}
