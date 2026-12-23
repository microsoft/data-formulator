// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// A space's landing page is read by visitors, not worked in: a wider column than the app's, in its text
// sizes (design-docs/69).

/** The column holding the chat, dataset tabs and descriptions: a share of the window (about 800px on a
 *  laptop), growing a little on large screens; the chat is the page's centre and should not get long. */
export const SPACE_COLUMN = 'clamp(680px, 58vw, 860px)';

/** Height of the block from the page's top to the tip line under the chat. It puts the chat a little above the screen's
 *  middle (which would be 50vh + 48px): a space's title is small, so a centred chat leaves the top looking empty. */
export const SPACE_CHAT_CENTRE = 'calc(45vh + 40px)';
