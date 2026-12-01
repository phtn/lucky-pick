import { createElement } from 'octane'

const alignmentClasses = {
  left: 'ps-4 text-left',
  center: 'px-5 text-center',
  right: 'pl-5 pr-4 text-right'
} as const

export const createHeader = (header: string, align: keyof typeof alignmentClasses = 'left') =>
  Object.assign(
    () => createElement('span', { className: `block truncate capitalize ${alignmentClasses[align]}` }, header),
    { headerText: header, headerAlign: align }
  )
