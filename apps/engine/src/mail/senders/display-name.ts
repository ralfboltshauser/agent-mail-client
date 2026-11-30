import libmime from 'libmime'

export function decodeSenderName(name: string | null): string | null {
  if (!name?.includes('=?')) return name
  const decoded = libmime.decodeWords(name)
  return decoded === name ? name : decoded.replace(/\p{Cc}+/gu, ' ').trim() || null
}
