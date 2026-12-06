// Ported from loyalty-admin/src/lib/syngenta/id-card-ocr.ts
// Keep field names identical to ParsedIdCardData for drop-in FE autofill.

export interface ParsedIdCardData {
  idNumber: string;
  thaiPrefix: string;
  thaiFirstName: string;
  thaiLastName: string;
  houseNo: string;
  soi: string;
  subdistrict: string;
  district: string;
  province: string;
  /** Buddhist era YYYYMMDD */
  birthDate: string;
}

const THAI_MONTH_TO_MM: Record<string, string> = {
  "ม.ค.": "01",
  "ม.ค": "01",
  มค: "01",
  "ก.พ.": "02",
  "ก.พ": "02",
  กพ: "02",
  "มี.ค.": "03",
  "มี.ค": "03",
  มีค: "03",
  "เม.ย.": "04",
  "เม.ย": "04",
  เมย: "04",
  "พ.ค.": "05",
  "พ.ค": "05",
  พค: "05",
  "มิ.ย.": "06",
  "มิ.ย": "06",
  มิย: "06",
  "ก.ค.": "07",
  "ก.ค": "07",
  กค: "07",
  "ส.ค.": "08",
  "ส.ค": "08",
  สค: "08",
  "ก.ย.": "09",
  "ก.ย": "09",
  กย: "09",
  "ต.ค.": "10",
  "ต.ค": "10",
  ตค: "10",
  "พ.ย.": "11",
  "พ.ย": "11",
  พย: "11",
  "ธ.ค.": "12",
  "ธ.ค": "12",
  ธค: "12",
};

/** Official Thai ID prefixes; trailing dots or internal spaces are often emitted by OCR. */
const THAI_PREFIX_PATTERN =
  "นางสาว|น\\.\\s*ส\\.?|นาย|นาง|ด\\.\\s*ช\\.?|ด\\.\\s*ญ\\.?|เด็กชาย|เด็กหญิง";
const THAI_PREFIX_RE = new RegExp(`^(${THAI_PREFIX_PATTERN})\\s*`);

function normalizePrefix(prefix: string): string {
  const cleaned = stripTrailingLabelPunctuation(prefix).replace(/\s+/g, "");
  if (cleaned === "น.ส" || cleaned === "น.ส.") return "น.ส.";
  if (cleaned === "ด.ช" || cleaned === "ด.ช.") return "ด.ช.";
  if (cleaned === "ด.ญ" || cleaned === "ด.ญ.") return "ด.ญ.";
  return cleaned;
}

function normalizeNameFields(
  rawPrefix: string,
  rawFirstName: string,
  rawLastName: string,
): { thaiPrefix: string; thaiFirstName: string; thaiLastName: string } {
  let thaiPrefix = normalizePrefix(rawPrefix);
  let thaiFirstName = stripTrailingLabelPunctuation(rawFirstName);
  let thaiLastName = stripTrailingLabelPunctuation(rawLastName);

  // Guard against broken "นาง" + "สาว <firstName>" split
  if (thaiPrefix === "นาง") {
    if (thaiFirstName === "สาว" && thaiLastName) {
      thaiPrefix = "นางสาว";
      const parts = thaiLastName.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        thaiFirstName = parts[0];
        thaiLastName = parts.slice(1).join(" ");
      } else {
        thaiFirstName = "";
      }
    } else if (/^สาว\s+/.test(thaiFirstName)) {
      thaiPrefix = "นางสาว";
      thaiFirstName = thaiFirstName.replace(/^สาว\s+/, "").trim();
    }
  }

  // Strip any leading Thai prefix stuck onto thaiFirstName (e.g. "นายบุญมา" or "นางสาว สมหญิง")
  const embeddedPrefix = thaiFirstName.match(THAI_PREFIX_RE);
  if (embeddedPrefix) {
    if (!thaiPrefix) {
      thaiPrefix = normalizePrefix(embeddedPrefix[1]);
    }
    thaiFirstName = thaiFirstName.slice(embeddedPrefix[0].length).trim();
  }

  // If full name landed in thaiFirstName with whitespace and thaiLastName is empty, split it
  if (thaiFirstName && !thaiLastName && /\s+/.test(thaiFirstName)) {
    const parts = thaiFirstName.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      thaiFirstName = parts[0];
      thaiLastName = parts.slice(1).join(" ");
    }
  }

  return { thaiPrefix, thaiFirstName, thaiLastName };
}

function normalizeBirthDate(raw: string): string {
  const value = raw.trim();
  if (!value) return "";

  const digits = value.replace(/[^\d]/g, "");
  if (/^\d{8}$/.test(digits)) {
    let year = parseInt(digits.slice(0, 4), 10);
    const monthDay = digits.slice(4, 8);
    if (year >= 1900 && year <= 2100) {
      year += 543;
    }
    return `${year}${monthDay}`;
  }

  const isoMatch = value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (isoMatch) {
    let year = parseInt(isoMatch[1], 10);
    if (year >= 1900 && year <= 2100) {
      year += 543;
    }
    return `${year}${isoMatch[2].padStart(2, "0")}${isoMatch[3].padStart(2, "0")}`;
  }

  const dobMatch = value.match(/(\d{1,2})\s+([^\s]+)\s+(\d{4})/);
  if (dobMatch) {
    const day = dobMatch[1].padStart(2, "0");
    const month = THAI_MONTH_TO_MM[dobMatch[2]] ?? "";
    let year = parseInt(dobMatch[3], 10);
    if (year >= 1900 && year <= 2100) {
      year += 543;
    }
    if (month) return `${year}${month}${day}`;
  }

  return "";
}

function normalizeSubdistrict(raw: string): string {
  return raw.trim().replace(/^(?:ตำบล|ต\.|แขวง)\s*/, "").trim();
}

function normalizeDistrict(raw: string): string {
  return raw.trim().replace(/^(?:อำเภอ|อ\.|เขต)\s*/, "").trim();
}

function normalizeProvince(raw: string): string {
  const cleaned = raw.trim().replace(/^(?:จังหวัด|จ\.)\s*/, "").trim();
  if (/กรุงเทพ|กทม/.test(cleaned)) return "กรุงเทพมหานคร";
  return cleaned;
}

function normalizeHouseNo(raw: string): string {
  return raw.trim().replace(/^(ที่อยู่|อยู่)\s*[:：]?\s*/, "").trim();
}

interface ParsedAddress {
  houseNo: string;
  subdistrict: string;
  district: string;
  province: string;
}

function parseThaiAddress(clean: string): ParsedAddress {
  let addrStart = clean.indexOf("ที่อยู่");
  if (addrStart < 0) {
    // Prefer a word-boundary-ish "อยู่" so we don't treat random text as address.
    const m = clean.match(/(?:^|\s)(อยู่)\s/);
    addrStart = m?.index != null ? m.index + (m[0].startsWith(" ") ? 1 : 0) : -1;
  }
  if (addrStart < 0) {
    return { houseNo: "", subdistrict: "", district: "", province: "" };
  }
  const tail = clean.slice(addrStart);

  let province = "";
  const provinceMatch = tail.match(/(?:จ\.|จังหวัด)\s*([^\s]+)/);
  if (provinceMatch) {
    province = normalizeProvince(provinceMatch[1]);
  }
  if (/กรุงเทพ|กทม/.test(tail)) {
    province = "กรุงเทพมหานคร";
  }

  const districtMatch = tail.match(/(?:อ\.|อำเภอ|เขต)\s*([^\s]+)/);
  const subdistrictMatch = tail.match(/(?:ต\.|ตำบล|แขวง)\s*([^\s]+)/);
  const district = normalizeDistrict(districtMatch?.[1] ?? "");
  const subdistrict = normalizeSubdistrict(subdistrictMatch?.[1] ?? "");

  const markers = [subdistrictMatch, districtMatch, provinceMatch]
    .filter((m): m is RegExpMatchArray => !!m && m.index !== undefined)
    .map((m) => m.index!);
  const cut = markers.length > 0 ? Math.min(...markers) : tail.length;
  const houseNo = normalizeHouseNo(tail.slice(0, cut));

  return { houseNo, subdistrict, district, province };
}

/** Normalize Gemini/Typhoon markdown/HTML so fallback regexes still match. */
export function normalizeIdCardOcrText(rawText: string): string {
  return rawText
    // Drop figure captions (Gemini often dumps visual analysis here).
    .replace(/<figure>[\s\S]*?<\/figure>/gi, " ")
    .replace(/<\/?page_number>/gi, " ")
    // Strip HTML table/line tags and Markdown table pipes before regex matching.
    .replace(/<[^>]+>/g, " ")
    .replace(/\|/g, " ")
    // Unwrap markdown emphasis / headings around Thai field labels.
    .replace(/[*_]{1,3}/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[\n\r]+/g, " ")
    .replace(/\s+/g, " ")
    // Gemini often inserts ":" / "：" after Thai field labels.
    .replace(
      /(ชื่อตัวและชื่อสกุล|เลขประจำตัวประชาชน|เกิดวันที่|ที่อยู่)\s*[:：]+/g,
      "$1 ",
    )
    .trim();
}

function stripTrailingLabelPunctuation(value: string): string {
  return value.replace(/[:：]+$/g, "").trim();
}

export function parseThaiIdCardText(rawText: string): ParsedIdCardData {
  const clean = normalizeIdCardOcrText(rawText);

  // Flexible label regex allowing spaces in label/prefix, falling back to standalone prefix + Thai name.
  let nameMatch = clean.match(
    new RegExp(
      `(?:ชื่อตัว\\s*และ\\s*(?:ชื่อ)?สกุล|ชื่อ\\s*[-–—]?\\s*(?:นาม)?สกุล)\\s*[:：]?\\s*(${THAI_PREFIX_PATTERN})?\\s*([^\\s:：]+)\\s+([^\\s:：]+)`,
    ),
  );
  if (!nameMatch) {
    nameMatch = clean.match(
      new RegExp(
        `(?:^|\\s)(${THAI_PREFIX_PATTERN})\\s*([ก-๙]{2,})\\s+([ก-๙]{2,})`,
      ),
    );
  }

  const names = normalizeNameFields(
    nameMatch?.[1] ?? "",
    nameMatch?.[2] ?? "",
    nameMatch?.[3] ?? "",
  );

  // Official layout is "X XXXX XXXXX XX X"; OCR may drop spaces or use dashes.
  let idMatch = clean.match(/(\d[\s-]*\d{4}[\s-]*\d{5}[\s-]*\d{2}[\s-]*\d)/);
  if (!idMatch) idMatch = clean.match(/(\d{13})/);

  const dobMatch = clean.match(
    /(?:เกิดวันที่|เกิดวันเดือนปี)\s*[:：]?\s*(\d{1,2})\s+([^\s]+)\s+(\d{4})/,
  );
  let birthDate = "";
  if (dobMatch) {
    birthDate = normalizeBirthDate(
      `${dobMatch[1]} ${dobMatch[2]} ${dobMatch[3]}`,
    );
  }

  const addr = parseThaiAddress(clean);

  return {
    idNumber: idMatch ? idMatch[0].replace(/[\s-]+/g, "") : "",
    thaiPrefix: names.thaiPrefix,
    thaiFirstName: names.thaiFirstName,
    thaiLastName: names.thaiLastName,
    houseNo: addr.houseNo,
    soi: "",
    subdistrict: addr.subdistrict,
    district: addr.district,
    province: addr.province,
    birthDate,
  };
}

function pickStr(
  obj: Record<string, unknown>,
  ...keys: string[]
): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") return val.trim();
  }
  return "";
}

function tryParseJsonObject(rawText: string): Record<string, unknown> | null {
  const unfenced = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to regex parser when output isn't valid JSON
  }
  return null;
}

export function parseThaiIdCardResponse(
  rawText: string,
): { parsed: ParsedIdCardData; mode: "json" | "regex" } {
  const jsonObj = tryParseJsonObject(rawText);
  if (!jsonObj) {
    return { parsed: parseThaiIdCardText(rawText), mode: "regex" };
  }

  const idRaw = pickStr(jsonObj, "idNumber", "id_number", "national_id");
  const names = normalizeNameFields(
    pickStr(jsonObj, "thaiPrefix", "thai_prefix", "prefix"),
    pickStr(jsonObj, "thaiFirstName", "thai_first_name", "first_name", "firstName"),
    pickStr(jsonObj, "thaiLastName", "thai_last_name", "last_name", "lastName"),
  );

  return {
    mode: "json",
    parsed: {
      idNumber: idRaw.replace(/\D/g, ""),
      thaiPrefix: names.thaiPrefix,
      thaiFirstName: names.thaiFirstName,
      thaiLastName: names.thaiLastName,
      houseNo: normalizeHouseNo(pickStr(jsonObj, "houseNo", "house_no", "address_line")),
      soi: pickStr(jsonObj, "soi"),
      subdistrict: normalizeSubdistrict(pickStr(jsonObj, "subdistrict", "tambon")),
      district: normalizeDistrict(pickStr(jsonObj, "district", "amphoe")),
      province: normalizeProvince(pickStr(jsonObj, "province", "changwat")),
      birthDate: normalizeBirthDate(pickStr(jsonObj, "birthDate", "birth_date", "dob")),
    },
  };
}
