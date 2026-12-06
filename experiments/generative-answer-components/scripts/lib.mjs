import { createLibrary, defineComponent } from '@openuidev/lang-core'
import { z } from 'zod'
const Clarification = defineComponent({
  name: 'Clarification',
  description: 'Clickable answer options when the wiki answer depends on a fact the user has not given. Each option is a short, complete follow-up question the user can send as is.',
  props: z.object({ question: z.string(), options: z.array(z.string()).min(2).max(4) }),
  component: null
})
const Deadline = defineComponent({
  name: 'Deadline',
  description: 'One deadline or obligation supported by the wiki, with its legal article.',
  props: z.object({ label: z.string(), deadline: z.string(), articleRef: z.string() }),
  component: null
})
const Deadlines = defineComponent({
  name: 'Deadlines',
  description: 'List of deadlines or obligations from the wiki.',
  props: z.object({ title: z.string(), items: z.array(Deadline.ref) }),
  component: null
})
const Answer = defineComponent({
  name: 'Answer',
  description: 'Root container for answer components.',
  props: z.object({ children: z.array(z.union([Clarification.ref, Deadlines.ref])) }),
  component: null
})
export const library = createLibrary({ components: [Answer, Clarification, Deadlines, Deadline], root: 'Answer' })
