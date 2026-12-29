module.exports = async (query) => {
  const input = String(query.url || '')
  const match = input.match(/https?:\/\/[^\s]+/)
  if (!match) throw new Error('no url')
  let url = match[0]
  for (let i = 0; i < 5; i++) {
    const id = url.match(/track_id=(\d+)/)
    if (id) return { track_id: id[1] }
    const res = await fetch(url, { redirect: 'manual' })
    const loc = res.headers.get('location')
    if (!loc) break
    url = new URL(loc, url).href
  }
  const id = url.match(/track_id=(\d+)/)
  if (id) return { track_id: id[1] }
  throw new Error('track_id not found')
}
