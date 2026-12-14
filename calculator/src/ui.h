/*
 * WEBCALC user interface for the TI-84 Plus CE.
 *
 * Hardware-independent UI: draws with graphx only. main.c feeds it key events,
 * serial lines and a 30 Hz tick, and gives it one callback to send a line.
 * A desktop shim (see harness/) runs this same file to produce screenshots.
 *
 * WIRE PROTOCOL v1 (ASCII, one message per line, '\n' ends a line)
 *
 *   calc -> bridge
 *     HI 1                 hello, repeated once a second until the bridge answers
 *     O <i>                open tile i
 *     O <i> <text>         open tile i with the text the user typed
 *     G <url>              open an address
 *     L <n>                follow link n on the current page
 *     Z                    back          F   reload
 *     B+                   bookmark the current page
 *     B?   BO <i>   BD <i> list bookmarks / open one / delete one
 *     Y?   YO <i>   YD <i> list history   / open one / delete one
 *     M                    about / status page
 *
 *   bridge -> calc
 *     V <text>             bridge version. Means "the page is connected".
 *     H <n>                start of the home tiles (n of them)
 *     I <kind><glyph>|<prompt>|<label>     one tile; empty prompt = no typing
 *                          kind: O open, U address bar, B bookmarks,
 *                                Y history, A about
 *     T <title>            start of a page
 *     U <url>
 *     N <rows> <links>
 *     R <s><text>          one row. s: ' ' text, '#' heading, '-' dim,
 *                          '=' result, '>' quote. Always send the style char.
 *     L <row> <c0> <c1> <n>    link n covers columns [c0,c1) of that row
 *     A <title>            start of a list
 *     K <i> <label>        one list item
 *     E                    end of whatever was being sent; every command
 *                          gets exactly one E (or one X)
 *     S <text>             toast
 *     X <text>             error toast, ends the request
 *
 * Rows are at most 39 characters, plain ASCII.
 */
#ifndef UI_H
#define UI_H

#include <stdbool.h>
#include <stdint.h>

#define UI_COLS       39
#define UI_MAX_LINES  300
#define UI_MAX_SPANS  200
#define UI_MAX_TILES  24
#define UI_MAX_LIST   24

typedef enum {
    K_NONE, K_UP, K_DOWN, K_LEFT, K_RIGHT, K_ENTER, K_CLEAR, K_DEL, K_MODE,
    K_GRAPH, K_ZOOM, K_WINDOW, K_YEQU, K_TRACE, K_PLUS, K_MINUS
} ui_key_t;

/* send: called with one complete line (no newline). host: shown on the connect screen. */
void ui_init(void (*send)(const char *line), const char *host);
void ui_set_link(bool usb_linked);        /* USB serial port is open */
void ui_message(const char *line);        /* one line from the bridge */
void ui_key(ui_key_t k);
void ui_char(char c);                     /* a typed character (only used while typing) */
void ui_set_alpha(uint8_t mode);          /* 0 off, 1 once, 2 lock: shown on the keyboard */
bool ui_typing(void);                     /* true while the text entry screen is up */
void ui_tick(void);                       /* about 30 times a second */
bool ui_dirty(void);
void ui_draw(void);
bool ui_wants_quit(void);
bool ui_ready(void);                      /* bridge has answered HI */

#endif
