import {
  WaybillTrackingResult,
  CostServiceOption,
  BulkTrackItem,
  WaybillStatus,
  ExtractedResi,
  PricelistCity,
  CostSource
} from '../types';
import * as XLSX from 'xlsx';

const SAVED_WAYBILLS_KEY = 'binderbyte_saved_waybills';

// ----------------- Local history (LocalStorage) -----------------

export function getSavedWaybills(): WaybillTrackingResult[] {
  try {
    const raw = localStorage.getItem(SAVED_WAYBILLS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

export function saveWaybillToHistory(item: WaybillTrackingResult): void {
  try {
    const existing = getSavedWaybills();
    const filtered = existing.filter((x) => x.awb !== item.awb);
    filtered.unshift(item);
    localStorage.setItem(SAVED_WAYBILLS_KEY, JSON.stringify(filtered.slice(0, 100)));
  } catch {
    // Ignore
  }
}

export function removeSavedWaybill(awb: string): WaybillTrackingResult[] {
  try {
    const existing = getSavedWaybills();
    const updated = existing.filter((x) => x.awb !== awb);
    localStorage.setItem(SAVED_WAYBILLS_KEY, JSON.stringify(updated));
    return updated;
  } catch {
    return [];
  }
}

export function clearAllSavedWaybills(): void {
  try {
    localStorage.removeItem(SAVED_WAYBILLS_KEY);
  } catch {
    // Ignore
  }
}

// ----------------- Single Track -----------------

/**
 * ✅ FIX Bug #3: parameter `number` (nomor telepon penerima) sesuai
 * dokumentasi BinderByte untuk JNE: ...&courier=jne&awb=...&number=xxxxx
 * Hanya diteruskan jika courier adalah JNE.
 */
export async function trackWaybill(
  awb: string,
  courier: string,
  number?: string
): Promise<WaybillTrackingResult> {
  const cleanAwb = awb.trim();
  if (!cleanAwb) throw new Error('Nomor resi tidak boleh kosong');

  const params = new URLSearchParams({
    awb: cleanAwb,
    courier
  });
  if (courier.toLowerCase() === 'jne' && number && number.trim()) {
    params.set('number', number.trim());
  }

  const response = await fetch(`/api/track?${params.toString()}`);
  const json = await response.json().catch(() => ({} as any));

  if (!response.ok || json?.status !== 200 || !json?.data) {
    throw new Error(json?.message || `Gagal melacak resi (HTTP ${response.status})`);
  }

  const result: WaybillTrackingResult = {
    ...json.data,
    lastChecked: new Date().toISOString()
  };
  saveWaybillToHistory(result);
  return result;
}

// ----------------- Bulk Track -----------------

/**
 * Bulk tracking di sisi client: kirim seluruh array ke server.
 * Server akan loop paralel panggil /v1/track per item (max 50).
 *
 * ✅ FIX Bug #3: tiap item boleh berisi `number` (nomor telepon penerima)
 * untuk kurir JNE — akan diteruskan ke BinderByte.
 */
export async function trackWaybillsBulk(
  items: { id: string; awb: string; courier: string; label?: string; number?: string }[],
  onProgress?: (
    completed: number,
    total: number,
    latestResult?: { id: string; result?: WaybillTrackingResult; errorMessage?: string; status: 'success' | 'error' }
  ) => void
): Promise<BulkTrackItem[]> {
  if (items.length === 0) return [];
  const maxItems = items.slice(0, 50);

  const response = await fetch('/api/track/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: maxItems })
  });

  const json = await response.json().catch(() => ({} as any));

  if (!response.ok || !Array.isArray(json?.results)) {
    throw new Error(json?.message || `Gagal menghubungi server tracking (HTTP ${response.status})`);
  }

  const resultsMap = new Map<string, BulkTrackItem>();
  let completed = 0;

  for (const itemRes of json.results) {
    completed++;
    const original = items.find((x) => x.id === itemRes.id);
    const bulkItem: BulkTrackItem = {
      id: itemRes.id,
      awb: itemRes.awb,
      courier: itemRes.courier,
      note: original?.label,
      status: itemRes.status === 'success' ? 'success' : 'error',
      result: itemRes.result,
      errorMessage: itemRes.errorMessage
    };
    resultsMap.set(itemRes.id, bulkItem);

    if (itemRes.result) saveWaybillToHistory(itemRes.result);

    if (onProgress) {
      onProgress(completed, maxItems.length, {
        id: itemRes.id,
        result: itemRes.result,
        errorMessage: itemRes.errorMessage,
        status: itemRes.status === 'success' ? 'success' : 'error'
      });
    }
  }

  return maxItems.map(
    (item) =>
      resultsMap.get(item.id) || {
        id: item.id,
        awb: item.awb,
        courier: item.courier,
        status: 'error' as const,
        errorMessage: 'Tidak ada respons dari server'
      }
  );
}

// ----------------- Cost (Cek Ongkir) -----------------

const DEFAULT_COST_COURIERS = [
  'jne',
  'pos',
  'tiki',
  'sicepat',
  'anteraja',
  'lion',
  'ninja',
  'sap',
  'ide',
  'jnt',
  'wahana',
  'spx'
];

/**
 * ✅ Dokumentasi BinderByte (perbaikan.txt): origin & destination adalah
 * district ID dari /v1/locations (mis. "dist_36.72.08" atau "33.74.01.1001").
 * Tidak ada lagi parameter "originType"/"destinationType" — tipe lokasi
 * ditentukan oleh prefix id-nya sendiri.
 *
 * Weight dikirim dalam GRAM dari frontend (untuk UX konsistensi), lalu
 * server proxy yang konversi ke KILOGRAM sesuai dokumentasi BinderByte.
 *
 * Parameter `sources` (BARU, perbaikan.txt #3): array sumber ongkir yang
 * dipakai. Default: ['binderbyte', 'pricelist'] — keduanya digabung.
 * User bisa set ['binderbyte'] atau ['pricelist'] saja via UI.
 */
export async function calculateShippingCost(
  origin: string,
  destination: string,
  weightGrams: number,
  couriers: string[] = DEFAULT_COST_COURIERS,
  sources: CostSource[] = ['binderbyte', 'pricelist'],
  opts: { originCity?: string; destCity?: string } = {}
): Promise<CostServiceOption[]> {
  const params = new URLSearchParams({
    origin,
    destination,
    weight: String(weightGrams),
    courier: couriers.join(','),
    source: sources.join(',')
  });
  if (opts.originCity) params.set('originCity', opts.originCity);
  if (opts.destCity) params.set('destCity', opts.destCity);

  const response = await fetch(`/api/cost?${params.toString()}`);

  // ✅ FIX JSON error: Cek content-type sebelum parse JSON.
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    const text = await response.text().catch(() => '');
    throw new Error(
      `Respons server bukan JSON (HTTP ${response.status}). ` +
        `Pastikan BINDERBYTE_API_KEY sudah di-set dan server berjalan. ` +
        `Potongan respons: ${text.slice(0, 80) || '(kosong)'}`
    );
  }

  const json = await response.json().catch(() => ({} as any));
  const okCode = json?.code === '200' || json?.code === 200 || json?.status === 200;
  if (!response.ok || !okCode) {
    throw new Error(json?.message || `Gagal mengambil data ongkir (HTTP ${response.status})`);
  }
  if (Array.isArray(json.data)) return json.data;
  return [];
}

// ----------------- Locations (sesuai dokumentasi BinderByte baru) -----------------
// Dokumentasi BinderByte (perbaikan.txt) hanya menyediakan SATU endpoint:
//   GET /v1/locations?search=<keyword>&api_key=<key>
// Response: { code, message, data: [{ id, type, label }] }
//
// Tipe 'type' yang dikembalikan bisa berupa:
//   - "province"   → id: "33"
//   - "city"       → id: "33.74"
//   - "district"   → id: "33.74.01"
//   - "village"    → id: "33.74.01.1001"
//
// Untuk Cek Ongkir, dokumentasi contoh menggunakan id dengan prefix
// "dist_36.72.08" / "village_36.72.08.1007". Frontend mengirim id mentah
// (mis. "33.74.01.1001") dan server proxy akan otomatis prefix-kan
// sesuai tipenya (lihat api/index.ts).

export interface LocationResult {
  id: string;
  type: 'province' | 'city' | 'district' | 'village' | string;
  label: string;
}

export async function fetchLocations(search: string): Promise<LocationResult[]> {
  const q = search.trim();
  if (q.length < 3) return [];
  const res = await fetch(`/api/locations?search=${encodeURIComponent(q)}`);
  const json = await res.json().catch(() => ({} as any));
  // Response BinderByte: { code: "200", message, data: [...] }
  const okCode = json?.code === '200' || json?.code === 200 || json?.status === 200;
  if (!res.ok || !okCode || !Array.isArray(json?.data)) {
    throw new Error(json?.message || 'Gagal mencari lokasi');
  }
  return json.data as LocationResult[];
}

// ----------------- Legacy aliases (kompatibilitas dengan kode lama) -----------------
// Beberapa komponen lama mungkin masih import nama-nama ini. Kita export
// stub yang melempar error informatif agar tidak silent-fail.
export interface Province {
  province_id: string;
  province: string;
}
export interface City {
  city_id: string;
  province_id: string;
  province: string;
  type: string;
  city_name: string;
  postal_code: string;
}
export interface District {
  district_id: string;
  city_id: string;
  province_id: string;
  province: string;
  type: string;
  city_name: string;
  district_name: string;
  postal_code: string;
}

/** @deprecated Gunakan fetchLocations() — endpoint /v1/provinces sudah tidak ada di dokumentasi BinderByte. */
export async function fetchProvinces(): Promise<Province[]> {
  throw new Error(
    'fetchProvinces() sudah tidak dipakai. Gunakan fetchLocations(search) sesuai dokumentasi BinderByte baru.'
  );
}

/** @deprecated Gunakan fetchLocations() — endpoint /v1/cities sudah tidak dipakai. */
export async function fetchCities(): Promise<City[]> {
  throw new Error(
    'fetchCities() sudah tidak dipakai. Gunakan fetchLocations(search) sesuai dokumentasi BinderByte baru.'
  );
}

/** @deprecated Gunakan fetchLocations() — endpoint /v1/districts sudah tidak dipakai. */
export async function fetchDistricts(_cityId: string): Promise<District[]> {
  throw new Error(
    'fetchDistricts() sudah tidak dipakai. Gunakan fetchLocations(search) sesuai dokumentasi BinderByte baru.'
  );
}

// ----------------- CSV Export -----------------

export function exportBulkToCSV(items: BulkTrackItem[]): void {
  const headers = [
    'Nomor Resi',
    'Kurir',
    'Status',
    'Catatan/Pengirim',
    'Penerima',
    'Asal',
    'Tujuan',
    'Terakhir Diupdate'
  ];
  const rows = items.map((item) => {
    const res = item.result;
    return [
      item.awb,
      res?.courierName || item.courier.toUpperCase(),
      res?.statusText || item.status,
      item.note || res?.summary?.shipper || '',
      res?.summary?.receiver || '',
      res?.summary?.origin || '',
      res?.summary?.destination || '',
      res?.lastChecked ? new Date(res.lastChecked).toLocaleString('id-ID') : ''
    ].map((val) => `"${String(val).replace(/"/g, '""')}"`);
  });

  const csvContent =
    'data:text/csv;charset=utf-8,﻿' +
    [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
  const encodedUri = encodeURI(csvContent);
  const link = document.createElement('a');
  link.setAttribute('href', encodedUri);
  link.setAttribute('download', `report_tracking_resi_${new Date().toISOString().slice(0, 10)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

// ----------------- Pricelist Cities (untuk dropdown Cek Ongkir) -----------------

export async function fetchPricelistCities(): Promise<PricelistCity> {
  const res = await fetch('/api/pricelist/cities');
  const json = await res.json().catch(() => ({} as any));
  if (!res.ok || json?.status !== 200) {
    throw new Error(json?.message || 'Gagal load pricelist cities');
  }
  return { origin: json?.data?.origin || [], destination: json?.data?.destination || [] };
}

// ----------------- AI Ekstrak Resi (KiosAPI) -----------------

// Batas Vercel untuk body request serverless adalah 4,5 MB. Kompres gambar
// besar di browser. Foto dikirim SATU per request: group Free KiosAPI sangat
// terbatas, dan cara ini memberi tiap model waktu ±42 detik (bukan 8 detik).
const MAX_IMAGE_EDGE = 1600;
const MAX_IMAGE_BYTES = 1_500_000;
// Base64 membengkak ~33%; 3 MB masih aman di bawah limit body Vercel 4,5 MB.
const MAX_BATCH_BYTES = 3_000_000;
const PER_IMAGE_DELAY_MS = 1_200;
const RATE_LIMIT_COOLDOWN_MS = 12_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 60_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** fetch dengan batas waktu; AbortController dipakai agar kompatibel luas. */
async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isRateLimitAiError(message?: string): boolean {
  return /429|rate.?limit|terlalu banyak permintaan|sibuk/i.test(message || '');
}

function isFatalAiError(message?: string): boolean {
  return /KIOSAPI_API_KEY|API key .*ditolak|HTTP 40[13]/i.test(message || '');
}

/** Perkecil foto besar agar muat di limit Vercel; kalau gagal, pakai aslinya. */
async function compressImage(file: File): Promise<File> {
  if (file.size <= MAX_IMAGE_BYTES || typeof createImageBitmap !== 'function') return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return file;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85)
    );
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name, { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

/** Kirim satu foto dengan satu model; hasil selalu urut sesuai input. */
async function requestExtractBatch(chunk: File[], model?: string): Promise<ExtractedResi[]> {
  const fd = new FormData();
  for (const file of chunk) fd.append('files', file, file.name);
  if (model) fd.append('model', model);

  // Jangan menggantung selamanya kalau serverless macet.
  const res = await fetchWithTimeout('/api/ai/extract-resi', { method: 'POST', body: fd }, 75_000);
  const json = await res.json().catch(() => ({} as any));
  if (!res.ok || json?.status !== 200) {
    throw new Error(json?.message || `HTTP ${res.status}: Gagal extract resi`);
  }

  const raw = Array.isArray(json?.results) ? (json.results as ExtractedResi[]) : [];
  return chunk.map(
    (file, i) =>
      raw[i] || {
        filename: file.name,
        ok: false,
        error: 'Server tidak mengembalikan hasil.'
      }
  );
}

/**
 * Kirim 1–50 gambar ke /api/ai/extract-resi (KiosAPI multi-model).
 *
 * Foto diproses SATU PER SATU. Tiap foto dicoba ke model pertama; kalau
 * gagal, model berikutnya dicoba lewat request baru. Dengan begitu tiap
 * model punya waktu ±42 detik (bukan 8 detik) dan foto tidak saling
 * menabrak rate limit group Free. Foto yang sudah berhasil tidak diulang.
 */
export async function extractResiWithAI(
  files: File[],
  onProgress?: (completed: number, total: number) => void,
  onStatus?: (message: string | null) => void,
  modelChain?: string[]
): Promise<ExtractedResi[]> {
  if (files.length === 0) return [];
  if (files.length > 50) {
    throw new Error('Maksimal 50 gambar per request.');
  }

  let chain = (modelChain || []).map((m) => m.trim()).filter(Boolean);
  if (chain.length === 0) {
    try {
      const health = await getAiHealth();
      chain = health.models.length > 0 ? health.models : health.model ? [health.model] : [];
    } catch {
      chain = [];
    }
  }
  // Buang duplikat tanpa mengubah urutan prioritas.
  chain = [...new Map(chain.map((m) => [m.toLowerCase(), m])).values()];
  if (chain.length === 0) {
    throw new Error('Daftar model AI belum tersedia. Tunggu status "AI siap" lalu coba lagi.');
  }

  onStatus?.('Menyiapkan dan mengompres gambar…');
  const prepared = await Promise.all(files.map(compressImage));

  // Kalau browser tidak bisa mengompres (mis. HEIC), jangan kirim file yang
  // pasti ditolak Vercel dengan error 413 yang membingungkan.
  const tooBig = prepared.find((file) => file.size > MAX_BATCH_BYTES);
  if (tooBig) {
    throw new Error(
      `Foto "${tooBig.name}" terlalu besar (${(tooBig.size / 1024 / 1024).toFixed(1)} MB). ` +
        'Kecilkan foto ke bawah 3 MB atau ubah ke JPG, lalu coba lagi.'
    );
  }

  const results: ExtractedResi[] = new Array(prepared.length);
  let completed = 0;
  let fatalError: string | null = null;

  onStatus?.('Membaca data resi dengan AI (multi-model)…');
  for (let index = 0; index < prepared.length; index++) {
    const file = prepared[index];

    if (fatalError) {
      results[index] = {
        filename: file.name,
        ok: false,
        error: fatalError,
        modelsTried: []
      };
      completed++;
      onProgress?.(completed, prepared.length);
      continue;
    }

    const modelsTried: string[] = [];
    let lastError = '';
    let lastRetryAfterMs: number | undefined;
    let success: ExtractedResi | null = null;
    let fatal = false;

    for (let m = 0; m < chain.length; m++) {
      const model = chain[m];
      modelsTried.push(model);
      onStatus?.(
        `Foto ${index + 1}/${prepared.length}: model ${m + 1}/${chain.length} (${model})…`
      );

      let result: ExtractedResi | null = null;
      try {
        const [first] = await requestExtractBatch([file], model);
        result = first || null;
      } catch (e: any) {
        const message = e?.message || 'Gagal menghubungi server AI.';
        result = { filename: file.name, ok: false, error: message };
        if (isFatalAiError(message)) fatal = true;
      }

      if (result?.ok) {
        success = { ...result, modelsTried: [...modelsTried] };
        break;
      }

      lastError = result?.error || lastError || 'Model tidak mengembalikan hasil.';
      lastRetryAfterMs = result?.retryAfterMs;
      if (result?.fatal || isFatalAiError(lastError)) {
        fatal = true;
        break;
      }

      // Rate limit Free bersifat sementara: beri jeda sebelum model
      // berikutnya supaya tidak menambah beban server yang sedang penuh.
      if (m < chain.length - 1) {
        if (isRateLimitAiError(lastError)) {
          const waitMs = Math.min(
            Math.max(lastRetryAfterMs || 0, RATE_LIMIT_COOLDOWN_MS + m * 3_000),
            MAX_RATE_LIMIT_COOLDOWN_MS
          );
          onStatus?.(
            `Rate limit KiosAPI. Menunggu ${Math.ceil(waitMs / 1000)} detik sebelum mencoba ${chain[m + 1]}…`
          );
          await sleep(waitMs);
        } else {
          await sleep(700);
        }
      }
    }

    results[index] =
      success || {
        filename: file.name,
        ok: false,
        error: lastError || 'Semua model AI gagal membaca gambar ini.',
        modelsTried: [...modelsTried],
        retryAfterMs: lastRetryAfterMs,
        fatal
      };

    if (fatal) {
      fatalError = lastError || 'API key KiosAPI ditolak.';
    }

    completed++;
    onProgress?.(completed, prepared.length);
    if (index < prepared.length - 1 && !fatalError) await sleep(PER_IMAGE_DELAY_MS);
  }

  onStatus?.(null);
  return results;
}

export async function getAiHealth(): Promise<{
  configured: boolean;
  reachable: boolean;
  model: string;
  models: string[];
  modelStatus?: { id: string; available?: boolean }[];
  baseUrl: string;
  apiKeyPresent: boolean;
  modelAvailable?: boolean;
  error?: string;
}> {
  const res = await fetch('/api/ai/health');
  const json = await res.json().catch(() => ({} as any));
  const models: string[] = Array.isArray(json?.models)
    ? json.models.map((m: any) => String(m || '')).filter(Boolean)
    : [];
  return {
    configured: Boolean(json?.configured),
    reachable: Boolean(json?.reachable),
    model: json?.model || models[0] || 'glm-5.3-flash-free',
    models,
    modelStatus: Array.isArray(json?.modelStatus)
      ? json.modelStatus.map((m: any) => ({
          id: String(m?.id || ''),
          available: typeof m?.available === 'boolean' ? m.available : undefined
        }))
      : undefined,
    baseUrl: json?.baseUrl || '',
    apiKeyPresent: Boolean(json?.apiKeyPresent),
    modelAvailable:
      typeof json?.modelAvailable === 'boolean' ? json.modelAvailable : undefined,
    error: json?.error
  };
}

// ----------------- Download helpers (CSV / XLSX) untuk hasil AI -----------------

/**
 * ✅ catatan.txt: Urutan kolom hasil ekspor =
 *   Ekspedisi, Pengirim, Penerima, No Resi, Biaya, Berat, Jumlah barang,
 *   Asuransi (khusus jnt cargo), Alamat.
 * Field Tujuan/Tanggal Kirim dihapus dari output akhir (user hanya minta
 * 9 kolom ini).
 */
const EXPORT_HEADERS = [
  'Ekspedisi',
  'Pengirim',
  'Penerima',
  'No Resi',
  'Biaya (IDR)',
  'Berat (Kg)',
  'Jumlah',
  'Asuransi (IDR)',
  'Alamat'
];

function extractRows(results: ExtractedResi[]) {
  return results.map((r, idx) => {
    const d = r.data || ({} as any);
    return {
      'No': idx + 1,
      'Ekspedisi': d.ekspedisi || '',
      'Pengirim': d.pengirim || '',
      'Penerima': d.penerima || '',
      'No Resi': d.noResi || '',
      'Biaya (IDR)': d.harga ?? '',
      'Berat (Kg)': d.loadKg ?? '',
      'Jumlah': d.jumlahBarang ?? '',
      'Asuransi (IDR)': d.asuransi ?? '',
      'Alamat': d.alamat || '',
      'Status': r.ok ? 'OK' : `Gagal: ${r.error || 'unknown'}`,
      'File Sumber': r.filename
    };
  });
}

export function downloadAsCSV(results: ExtractedResi[], filenamePrefix: string = 'export_resi_ai'): void {
  const rows = extractRows(results);
  // ✅ perbaikan.txt #3: susunan header sesuai urutan user
  const headers = ['No', ...EXPORT_HEADERS];
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(
      headers
        .map((h) => {
          const v = (row as any)[h];
          const s = v == null ? '' : String(v);
          return `"${s.replace(/"/g, '""')}"`;
        })
        .join(',')
    );
  }
  const csv = '﻿' + lines.join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, `${filenamePrefix}_${new Date().toISOString().slice(0, 10)}.csv`);
}

export function downloadAsXLSX(results: ExtractedResi[], filenamePrefix: string = 'export_resi_ai'): void {
  const rows = extractRows(results);
  const headers = ['No', ...EXPORT_HEADERS];
  const aoa: any[][] = [headers, ...rows.map((r) => headers.map((h) => (r as any)[h]))];
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  // Auto-size columns kasar
  ws['!cols'] = headers.map((h) => ({ wch: Math.min(40, Math.max(10, h.length + 2)) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Hasil Ekstraksi');
  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  const blob = new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  triggerDownload(blob, `${filenamePrefix}_${new Date().toISOString().slice(0, 10)}.xlsx`);
}

/** Copy tabel ke clipboard sebagai TSV (Excel-friendly paste). */
export async function copyAsTSV(results: ExtractedResi[]): Promise<boolean> {
  const rows = extractRows(results);
  const headers = ['No', ...EXPORT_HEADERS];
  const lines = [headers.join('\t')];
  for (const row of rows) {
    lines.push(
      headers
        .map((h) => {
          const v = (row as any)[h];
          return v == null ? '' : String(v).replace(/\t/g, ' ').replace(/\n/g, ' ');
        })
        .join('\t')
    );
  }
  const tsv = lines.join('\n');
  try {
    await navigator.clipboard.writeText(tsv);
    return true;
  } catch {
    return false;
  }
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type { WaybillStatus, CostSource };
