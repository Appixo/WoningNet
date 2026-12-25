// Whether you can sign up for a nieuwbouw project right now.
//
// "Binnenkort in verkoop" contains "in verkoop" but is not open yet. Treating it
// as open would also swallow the alert for the moment the sale really starts.

const OPEN = /verkoop|verhuur|inschrijv|beschikbaar/i;
const NOT_OPEN = /binnenkort|verwacht|gesloten/i;

export const isOpenStatus = (status) => OPEN.test(status ?? '') && !NOT_OPEN.test(status ?? '');
