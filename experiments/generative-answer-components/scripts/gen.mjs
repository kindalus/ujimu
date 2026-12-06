import { library } from './lib.mjs'
process.stdout.write(library.prompt({ inlineMode: true, preamble: 'Answer components are optional. Use them only as described in the Ujimu consultation rules.' }))
