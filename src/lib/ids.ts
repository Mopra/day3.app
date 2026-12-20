const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export type IdPrefix =
  | "acc"
  | "usr"
  | "dom"
  | "snd"
  | "aud"
  | "sub"
  | "frm"
  | "fld"
  | "seg"
  | "top"
  | "tsub"
  | "imp"
  | "cmp"
  | "img"
  | "rcp"
  | "eml"
  // transactional_email_recipients: one recipient of one API email
  | "emr"
  | "evt"
  | "sup"
  | "rsk"
  // content_reviews — one cached pre-send verdict per (account, content fingerprint)
  | "cvw"
  | "job"
  | "ntf"
  | "dnsint"
  | "key"
  | "idem"
  | "whe"
  | "whd"
  // Automations. `nd` is the stable node key (see automation_nodes.key) rather
  // than a row id: it is minted once in the draft and copied into every
  // published version, so it identifies a step across edits.
  | "aut"
  | "aev"
  | "aun"
  | "nd"
  | "aee"
  | "aen";

export function newId(prefix: IdPrefix): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % 32];
  return `${prefix}_${out}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}
