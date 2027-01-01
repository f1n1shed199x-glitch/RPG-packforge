const LIMIT = 1200
const CONTEXT = 64

function boundary(text, index) {
  if (index > 0 && index < text.length &&
      /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index])) return index - 1
  return text[index - 1] === '\r' && text[index] === '\n' ? index - 1 : index
}

export function segmentText(text) {
  const chapters = [], segments = []
  let chapter, paragraph = 0
  function addChapter(title, start) {
    if (chapter) chapter.end = start
    chapter = { title, start, end: text.length }
    chapters.push(chapter)
  }

  function split(end) {
    while (paragraph < end) {
      let stop = end
      if (end - paragraph > LIMIT) {
        stop = boundary(text, paragraph + LIMIT)
        const window = text.slice(paragraph, stop)
        const sentences = window.matchAll(/[。！？!?；;]+|[.](?=\s)/g)
        const lines = window.matchAll(/\r\n|\r|\n/g)
        let lastEnd = 0
        for (const match of sentences) lastEnd = match.index + match[0].length
        if (!lastEnd) {
          for (const match of lines) lastEnd = match.index + match[0].length
        }
        if (lastEnd) stop = paragraph + lastEnd
      }
      const contextStart = boundary(text, Math.max(chapter.start, paragraph - CONTEXT))
      segments.push({ chapter: chapters.length - 1, start: paragraph, end: stop, contextStart, done: false })
      paragraph = stop
    }
  }

  for (const line of text.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)) {
    if (!line[0]) break
    const start = line.index
    const body = line[0].replace(/[\r\n]+$/, '')
    const heading = body.match(/^ {0,3}#{1,6}[ \t]+(.+)$/) ||
      body.match(/^\s*(第[一二三四五六七八九十百零\d]+[章节回卷].*)$/)
    if (heading) {
      split(start)
      addChapter(heading[1].trim(), start)
      split(start + line[0].length)
    } else {
      if (!chapter) addChapter('正文', 0)
      if (!body.trim()) split(start + line[0].length)
    }
  }
  split(text.length)
  return { chapters, segments }
}