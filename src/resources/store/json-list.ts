/** A JSON list of strings from a stored column; anything else reads as empty rather than failing the read. */
export function stringList(json: string): string[] {
  try {
    const value: unknown = JSON.parse(json)
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}
