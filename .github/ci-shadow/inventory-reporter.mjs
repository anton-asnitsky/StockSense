import {relative,sep} from 'node:path'

// Preserve raw machine names (including newlines) before stdout masking.
export default async function* inventory(stream) {
  const stack=[]
  for await (const {type,data:d} of stream) {
    if(type==='test:start') stack[d.nesting]=d.name
    if(type==='test:pass'||type==='test:fail') {
      const file=relative(process.cwd(),d.file).split(sep).join('/')
      const row=[file,...stack.slice(0,d.nesting),d.name]
      const ok=type==='test:pass'&&!d.todo&&!d.skip&&!d.details?.error
      yield JSON.stringify({row,ok})+'\n'
    }
    if(type==='test:coverage') yield JSON.stringify({lines:d.summary.totals.coveredLinePercent})+'\n'
  }
}
