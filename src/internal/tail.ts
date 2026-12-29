const TAIL = 4000;
/** The last TAIL characters of `text`, from between two characters, not inside one written as two code units. */
export const tail = (text: string) => text.length > TAIL ? text.slice(-TAIL).replace(/^[\uDC00-\uDFFF]/, "") : text;
