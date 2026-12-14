/*
 * WEBCALC user interface. See ui.h for the protocol.
 * Screens: connect, home (tile grid), page (text browser), list, text entry.
 * The five keys under the screen (Y= Window Zoom Trace Graph) are soft keys.
 */
#include "ui.h"

#include <graphx.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ------------------------------------------------------------------ colours */
enum {
    C_BG, C_PANEL, C_PANEL2, C_BORDER, C_TEXT, C_DIM, C_ACCENT, C_ACCENT_D,
    C_LINK, C_HEAD, C_GOOD, C_BAD, C_WARN, C_BLACK, C_WHITE, C_RESULT,
    C_T0 /* 16..23: tile colours */
};
#define RGB(r, g, b) gfx_RGBTo1555(r, g, b)
static const uint16_t palette[24] = {
    RGB(10, 15, 30),   RGB(20, 27, 48),   RGB(32, 43, 76),   RGB(52, 68, 115),
    RGB(228, 233, 245), RGB(125, 137, 172), RGB(64, 156, 255), RGB(28, 84, 160),
    RGB(120, 196, 255), RGB(255, 209, 102), RGB(91, 211, 139), RGB(255, 107, 107),
    RGB(255, 180, 84), RGB(0, 0, 0),       RGB(255, 255, 255), RGB(155, 231, 164),
    RGB(64, 156, 255), RGB(91, 211, 139), RGB(255, 159, 67), RGB(179, 136, 255),
    RGB(255, 107, 107), RGB(72, 219, 213), RGB(255, 209, 102), RGB(255, 128, 191)
};

/* ------------------------------------------------------------------- layout */
#define SCREEN_W   320
#define BAR_Y      224            /* soft key bar */
#define TOP_H      20
#define CONTENT_Y  23
#define VIS        22             /* visible text rows in the page view */
#define STATUS_Y   (CONTENT_Y + VIS * 8 + 2)
#define TILE_W     70
#define TILE_H     56
#define PER_PAGE   12

/* -------------------------------------------------------------------- state */
typedef struct { char text[UI_COLS + 1]; char style; } row_t;
typedef struct { uint16_t line; uint8_t c0, c1, n; } span_t;
typedef struct { char kind, glyph; char prompt[32]; char label[20]; } tile_t;

typedef enum { ST_CONNECT, ST_HOME, ST_PAGE, ST_LIST, ST_INPUT } state_t;
typedef enum { B_NONE, B_TILES, B_PAGE, B_LIST } build_t;
typedef enum { IN_URL, IN_TILE } input_t;

static void (*g_send)(const char *line);
static const char *g_host = "";
static state_t state = ST_CONNECT, ret_state = ST_HOME;
static build_t building = B_NONE;
static bool usb_up, ready, busy, dirty = true, quit_req;
static uint16_t frame, busy_frames;
static uint8_t alpha_mode;

static tile_t tiles[UI_MAX_TILES];
static uint8_t ntiles, tile_sel;

static char page_title[40], page_url[64];
static row_t rows[UI_MAX_LINES];
static uint16_t nrows;
static span_t spans[UI_MAX_SPANS];
static uint16_t nspans, top;
static int16_t sel_span = -1;
static bool have_page;

static char list_title[32], list_items[UI_MAX_LIST][40], list_kind;
static uint8_t nlist, list_sel;

static char in_prompt[40], in_buf[64];
static uint8_t in_len, in_layer, in_r, in_c, in_tile;
static input_t in_target;

static char toast[48];
static uint8_t toast_color, toast_ttl;

/* ------------------------------------------------------------------ helpers */
static void scpy(char *d, size_t n, const char *s) {
    strncpy(d, s, n - 1);
    d[n - 1] = 0;
}

static void tx(const char *s) { if (g_send) g_send(s); }

static void cmd(const char *c) {
    tx(c);
    busy = true;
    busy_frames = 0;
    dirty = true;
}

static void cmd_n(const char *c, int n) {
    char b[24];
    snprintf(b, sizeof b, "%s %d", c, n);
    cmd(b);
}

static void set_toast(const char *s, uint8_t color) {
    scpy(toast, sizeof toast, s);
    toast_color = color;
    toast_ttl = 75;
    dirty = true;
}

static void fillr(int x, int y, int w, int h, uint8_t c) {
    gfx_SetColor(c);
    gfx_FillRectangle(x, y, w, h);
}

static void rfill(int x, int y, int w, int h, uint8_t c) {
    gfx_SetColor(c);
    gfx_FillRectangle(x + 1, y, w - 2, h);
    gfx_FillRectangle(x, y + 1, w, h - 2);
}

static void rframe(int x, int y, int w, int h, uint8_t c) {
    gfx_SetColor(c);
    gfx_HorizLine(x + 1, y, w - 2);
    gfx_HorizLine(x + 1, y + h - 1, w - 2);
    gfx_VertLine(x, y + 1, h - 2);
    gfx_VertLine(x + w - 1, y + 1, h - 2);
}

static void txt(int x, int y, const char *s, uint8_t fg) {
    gfx_SetTextFGColor(fg);
    gfx_PrintStringXY(s, x, y);
}

static void txtc(int cx, int y, const char *s, uint8_t fg) {
    txt(cx - (int)gfx_GetStringWidth(s) / 2, y, s, fg);
}

/* print at most n characters of s */
static void txtn(int x, int y, const char *s, size_t n, uint8_t fg) {
    char b[UI_COLS + 4];
    if (n > UI_COLS + 3) n = UI_COLS + 3;
    strncpy(b, s, n);
    b[n] = 0;
    txt(x, y, b, fg);
}

static void draw_busy(int cx, int y) {
    for (int i = 0; i < 3; i++) {
        gfx_SetColor(i == (frame / 6) % 3 ? C_ACCENT : C_BORDER);
        gfx_FillCircle(cx + (i - 1) * 9, y, 2);
    }
}

static void header(const char *title, const char *right, uint8_t dot) {
    fillr(0, 0, SCREEN_W, TOP_H, C_PANEL);
    gfx_SetColor(C_BORDER);
    gfx_HorizLine(0, TOP_H, SCREEN_W);
    txt(8, 6, title, C_TEXT);
    int w = (int)gfx_GetStringWidth(right);
    txt(312 - w, 6, right, C_DIM);
    gfx_SetColor(dot);
    gfx_FillCircle(312 - w - 8, 10, 3);
    if (busy) draw_busy(168, 10);
}

static void softbar(const char *a, const char *b, const char *c, const char *d, const char *e) {
    const char *l[5];
    l[0] = a; l[1] = b; l[2] = c; l[3] = d; l[4] = e;
    fillr(0, BAR_Y, SCREEN_W, 16, C_PANEL);
    gfx_SetColor(C_BORDER);
    gfx_HorizLine(0, BAR_Y, SCREEN_W);
    for (int i = 0; i < 5; i++) {
        if (i) { gfx_SetColor(C_BORDER); gfx_VertLine(i * 64, BAR_Y + 3, 11); }
        if (l[i][0]) txtc(i * 64 + 32, BAR_Y + 5, l[i], C_TEXT);
    }
}

static void draw_toast(void) {
    if (!toast_ttl) return;
    int w = (int)strlen(toast) * 8 + 18;
    int x = (SCREEN_W - w) / 2, y = BAR_Y - 20;
    rfill(x, y, w, 16, C_PANEL2);
    rframe(x, y, w, 16, toast_color);
    txt(x + 9, y + 4, toast, C_TEXT);
}

/* -------------------------------------------------------------------- icons */
static void icon(char g, int cx, int cy, uint8_t col, uint8_t bg) {
    gfx_SetColor(col);
    switch (g) {
    case 's': /* search */
        gfx_Circle(cx - 3, cy - 3, 7);
        gfx_Circle(cx - 3, cy - 3, 6);
        gfx_Line(cx + 2, cy + 2, cx + 9, cy + 9);
        gfx_Line(cx + 3, cy + 2, cx + 10, cy + 9);
        gfx_Line(cx + 2, cy + 3, cx + 9, cy + 10);
        break;
    case 'w': /* wikipedia */
        gfx_SetTextScale(2, 2);
        txt(cx - 8, cy - 8, "W", col);
        gfx_SetTextScale(1, 1);
        break;
    case 'n': /* news / text page */
        gfx_Rectangle(cx - 10, cy - 9, 20, 18);
        gfx_FillRectangle(cx - 7, cy - 6, 6, 6);
        gfx_HorizLine(cx + 1, cy - 5, 6);
        gfx_HorizLine(cx + 1, cy - 2, 6);
        gfx_HorizLine(cx - 7, cy + 3, 14);
        gfx_HorizLine(cx - 7, cy + 6, 10);
        break;
    case 'c': /* weather: sun */
        gfx_FillCircle(cx, cy, 5);
        gfx_Line(cx + 8, cy, cx + 11, cy);   gfx_Line(cx - 8, cy, cx - 11, cy);
        gfx_Line(cx, cy + 8, cx, cy + 11);   gfx_Line(cx, cy - 8, cx, cy - 11);
        gfx_Line(cx + 6, cy + 6, cx + 8, cy + 8);   gfx_Line(cx - 6, cy - 6, cx - 8, cy - 8);
        gfx_Line(cx + 6, cy - 6, cx + 8, cy - 8);   gfx_Line(cx - 6, cy + 6, cx - 8, cy + 8);
        break;
    case 'm': /* math: keypad */
        for (int r = 0; r < 3; r++)
            for (int c = 0; c < 3; c++)
                gfx_FillRectangle(cx - 10 + c * 7, cy - 10 + r * 7, 6, 6);
        break;
    case 'a': /* four point star */
        gfx_FillTriangle(cx, cy - 11, cx - 3, cy, cx + 3, cy);
        gfx_FillTriangle(cx, cy + 11, cx - 3, cy, cx + 3, cy);
        gfx_FillTriangle(cx - 11, cy, cx, cy - 3, cx, cy + 3);
        gfx_FillTriangle(cx + 11, cy, cx, cy - 3, cx, cy + 3);
        break;
    case 'h': /* hacker news */
        rfill(cx - 10, cy - 10, 20, 20, col);
        txt(cx - 4, cy - 4, "Y", bg);
        break;
    case 'b': /* bookmark ribbon */
        gfx_FillRectangle(cx - 6, cy - 10, 13, 20);
        gfx_SetColor(bg);
        gfx_FillTriangle(cx - 6, cy + 10, cx + 6, cy + 10, cx, cy + 3);
        break;
    case 'y': /* history clock */
        gfx_Circle(cx, cy, 10);
        gfx_Circle(cx, cy, 9);
        gfx_Line(cx, cy, cx, cy - 7);
        gfx_Line(cx, cy, cx + 5, cy + 3);
        break;
    case 'i': /* info */
        gfx_Circle(cx, cy, 10);
        gfx_Circle(cx, cy, 9);
        txt(cx - 3, cy - 4, "i", col);
        break;
    case 'u': /* address: two rings */
        gfx_Circle(cx - 4, cy, 6);
        gfx_Circle(cx + 4, cy, 6);
        gfx_HorizLine(cx - 3, cy, 7);
        break;
    case 'g': /* globe */
    default:
        gfx_Circle(cx, cy, 10);
        gfx_Ellipse(cx, cy, 4, 10);
        gfx_HorizLine(cx - 10, cy, 21);
        gfx_HorizLine(cx - 8, cy - 5, 17);
        gfx_HorizLine(cx - 8, cy + 5, 17);
        break;
    }
}

/* ------------------------------------------------------------------ screens */
static void draw_connect(void) {
    gfx_FillScreen(C_BG);
    gfx_SetTextScale(3, 3);
    txtc(160, 12, "WEBCALC", C_ACCENT);
    gfx_SetTextScale(1, 1);
    txtc(160, 44, "Web browser for the TI-84 Plus CE", C_DIM);

    rfill(20, 62, 280, 112, C_PANEL);
    rframe(20, 62, 280, 112, C_BORDER);
    static const char *const steps[3] = {
        "Plug it into a computer (USB)",
        "In Chrome or Edge, open:",
        "Click Connect, choose this calc"
    };
    int ys[3] = { 76, 106, 146 };
    for (int i = 0; i < 3; i++) {
        gfx_SetColor(C_ACCENT_D);
        gfx_FillCircle(38, ys[i] + 4, 8);
        char n[2] = { (char)('1' + i), 0 };
        txt(35, ys[i], n, C_WHITE);
        txt(54, ys[i], steps[i], C_TEXT);
    }
    txt(54, 120, g_host, C_LINK);

    const char *dots[4] = { "", ".", "..", "..." };
    char line[48];
    if (!usb_up) {
        snprintf(line, sizeof line, "USB: not connected%s", dots[(frame / 10) % 4]);
        gfx_SetColor(C_WARN);
    } else {
        snprintf(line, sizeof line, "USB linked. Waiting for page%s", dots[(frame / 10) % 4]);
        gfx_SetColor(C_GOOD);
    }
    gfx_FillCircle(44, 192, 4);
    txt(56, 188, line, C_TEXT);
    softbar("", "", "", "", "Quit");
}

static void tile_label(const char *label, char *l1, char *l2) {
    /* up to two lines of 8 characters; never split inside a word */
    size_t n = strlen(label);
    l1[0] = l2[0] = 0;
    const char *sp = strchr(label, ' ');
    if (n <= 8 || !sp || (size_t)(sp - label) > 8) {
        memcpy(l1, label, n < 8 ? n : 8);
        l1[n < 8 ? n : 8] = 0;
        return;
    }
    memcpy(l1, label, (size_t)(sp - label));
    l1[sp - label] = 0;
    memcpy(l2, sp + 1, strlen(sp + 1) < 8 ? strlen(sp + 1) : 8);
    l2[strlen(sp + 1) < 8 ? strlen(sp + 1) : 8] = 0;
}

static void draw_home(void) {
    gfx_FillScreen(C_BG);
    header("WEBCALC", ready ? "online" : "waiting", ready ? C_GOOD : C_WARN);
    uint8_t first = (uint8_t)((tile_sel / PER_PAGE) * PER_PAGE);
    for (uint8_t k = 0; k < PER_PAGE && first + k < ntiles; k++) {
        uint8_t i = (uint8_t)(first + k);
        int x = 8 + (k % 4) * 78, y = 27 + (k / 4) * 62;
        bool sel = (i == tile_sel);
        uint8_t bg = sel ? C_PANEL2 : C_PANEL;
        rfill(x, y, TILE_W, TILE_H, bg);
        rframe(x, y, TILE_W, TILE_H, sel ? C_ACCENT : C_BORDER);
        if (sel) { gfx_SetColor(C_ACCENT); gfx_Rectangle(x + 1, y + 1, TILE_W - 2, TILE_H - 2); }
        icon(tiles[i].glyph, x + TILE_W / 2, y + 19, (uint8_t)(C_T0 + (i & 7)), bg);
        char l1[10], l2[10];
        tile_label(tiles[i].label, l1, l2);
        if (l2[0]) {
        	txtc(x + TILE_W / 2, y + 35, l1, C_TEXT);
        	txtc(x + TILE_W / 2, y + 44, l2, C_TEXT);
        } else {
            txtc(x + TILE_W / 2, y + 40, l1, C_TEXT);
        }
    }
    if (ntiles == 0) txtc(160, 100, "Waiting for the page...", C_DIM);
    /* hint line and page dots */
    if (ntiles) {
        char hint[48];
        const tile_t *t = &tiles[tile_sel];
        if (t->prompt[0]) snprintf(hint, sizeof hint, "Enter: %s", t->prompt);
        else snprintf(hint, sizeof hint, "Enter: open %s", t->label);
        txtn(8, 212, hint, 38, C_DIM);
    }
    uint8_t pages = (uint8_t)((ntiles + PER_PAGE - 1) / PER_PAGE);
    if (pages > 1)
        for (uint8_t p = 0; p < pages; p++) {
            gfx_SetColor(p == tile_sel / PER_PAGE ? C_ACCENT : C_BORDER);
            gfx_FillCircle(300 + p * 8 - (pages - 1) * 4, 216, 2);
        }
    softbar("URL", "History", "Marks", "About", "Quit");
}

static uint8_t style_color(char s) {
    switch (s) {
    case '#': return C_HEAD;
    case '-': case '>': return C_DIM;
    case '=': return C_RESULT;
    default: return C_TEXT;
    }
}

static int16_t first_visible_span(void) {
    for (uint16_t i = 0; i < nspans; i++)
        if (spans[i].line >= top && spans[i].line < top + VIS) return (int16_t)i;
    return -1;
}

static int16_t last_visible_span(void) {
    for (int i = (int)nspans - 1; i >= 0; i--)
        if (spans[i].line >= top && spans[i].line < top + VIS) return (int16_t)i;
    return -1;
}

static void draw_row(uint16_t line, int y, uint16_t si) {
    const row_t *r = &rows[line];
    uint8_t base = style_color(r->style);
    int len = (int)strlen(r->text), col = 0;
    if (r->style == '>') fillr(1, y, 2, 8, C_BORDER);
    for (; si < nspans && spans[si].line == line; si++) {
        int c0 = spans[si].c0, c1 = spans[si].c1;
        if (c1 > len) c1 = len;
        if (c0 >= c1 || c0 < col) continue;
        if (c0 > col) txtn(4 + 8 * col, y, r->text + col, (size_t)(c0 - col), base);
        bool sel = ((int16_t)si == sel_span);
        if (sel) fillr(3 + 8 * c0, y - 1, 8 * (c1 - c0) + 2, 10, C_ACCENT_D);
        txtn(4 + 8 * c0, y, r->text + c0, (size_t)(c1 - c0), sel ? C_WHITE : C_LINK);
        col = c1;
    }
    if (col < len) txt(4 + 8 * col, y, r->text + col, base);
}

static void draw_page(void) {
    gfx_FillScreen(C_BG);
    /* address bar */
    fillr(0, 0, SCREEN_W, TOP_H, C_PANEL);
    gfx_SetColor(C_BORDER);
    gfx_HorizLine(0, TOP_H, SCREEN_W);
    rfill(5, 3, 310, 14, C_BG);
    rframe(5, 3, 310, 14, C_BORDER);
    if (busy) {
        draw_busy(160, 10);
    } else {
        const char *u = page_url[0] ? page_url : page_title;
        size_t n = strlen(u);
        txtn(10, 6, u, 37, C_TEXT);
        if (n > 37) txt(10 + 37 * 8 - 8, 6, "~", C_DIM);
    }
    /* body */
    uint16_t si = 0;
    for (uint16_t k = 0; k < VIS && top + k < nrows; k++) {
        uint16_t line = (uint16_t)(top + k);
        while (si < nspans && spans[si].line < line) si++;
        draw_row(line, CONTENT_Y + k * 8, si);
    }
    /* scrollbar */
    if (nrows > VIS) {
        int th = VIS * 8, h = th * VIS / nrows;
        if (h < 8) h = 8;
        int y = CONTENT_Y + (th - h) * top / (nrows - VIS);
        fillr(316, CONTENT_Y, 3, th, C_PANEL);
        fillr(316, y, 3, h, C_ACCENT);
    }
    /* status strip */
    fillr(0, STATUS_Y, SCREEN_W, BAR_Y - STATUS_Y, C_PANEL);
    char st[48];
    if (sel_span >= 0) snprintf(st, sizeof st, "link %u  (%d of %u)", spans[sel_span].n, sel_span + 1, nspans);
    else snprintf(st, sizeof st, "%u links", nspans);
    txt(6, STATUS_Y + 3, st, C_DIM);
    int pct = nrows <= VIS ? 100 : (int)((top + VIS) * 100 / nrows);
    snprintf(st, sizeof st, "%d%%", pct);
    txt(314 - (int)gfx_GetStringWidth(st), STATUS_Y + 3, st, C_DIM);
    softbar("URL", "Back", "+Mark", "Reload", "Home");
}

static void draw_list(void) {
    gfx_FillScreen(C_BG);
    char r[24];
    snprintf(r, sizeof r, "%u items", nlist);
    header(list_title, r, C_ACCENT);
    if (nlist == 0) txtc(160, 100, "Nothing here yet", C_DIM);
    uint8_t first = list_sel >= 10 ? (uint8_t)(list_sel - 9) : 0;
    for (uint8_t k = 0; k < 10 && first + k < nlist; k++) {
        uint8_t i = (uint8_t)(first + k);
        int y = 26 + k * 19;
        bool sel = (i == list_sel);
        rfill(6, y, 308, 17, sel ? C_PANEL2 : C_BG);
        if (sel) fillr(6, y + 1, 3, 15, C_ACCENT);
        txtn(16, y + 5, list_items[i], 36, sel ? C_WHITE : C_TEXT);
    }
    softbar("Open", "Delete", "", "", "Home");
}

/* ------------------------------------------------------- text entry screen */
static const char *const layers[3][4] = {
    { "1234567890", "qwertyuiop", "asdfghjkl-", "zxcvbnm./:" },
    { "1234567890", "QWERTYUIOP", "ASDFGHJKL_", "ZXCVBNM,?!" },
    { "()^*+-/=.,", "?&%_:;'\"@#", "!<>[]{}|~\\", "0123456789" }
};
static const char *const layer_name[3] = { "abc", "ABC", "#+=" };
static const uint8_t bottom_start[4] = { 0, 2, 6, 8 };
static const uint8_t bottom_width[4] = { 2, 4, 2, 2 };

static uint8_t bottom_index(uint8_t c) { return c < 2 ? 0 : c < 6 ? 1 : c < 8 ? 2 : 3; }

static void draw_input(void) {
    gfx_FillScreen(C_BG);
    fillr(0, 0, SCREEN_W, TOP_H, C_PANEL);
    gfx_SetColor(C_BORDER);
    gfx_HorizLine(0, TOP_H, SCREEN_W);
    txtn(8, 6, in_prompt, 30, C_TEXT);
    if (alpha_mode) txt(312 - 6 * 8, 6, alpha_mode == 2 ? "A-LOCK" : "ALPHA", C_WARN);

    rfill(8, 28, 304, 24, C_PANEL);
    rframe(8, 28, 304, 24, C_ACCENT);
    int shown = in_len > 36 ? 36 : in_len;
    txtn(16, 36, in_buf + (in_len - shown), (size_t)shown, C_TEXT);
    if ((frame / 12) % 2 == 0) fillr(16 + shown * 8, 34, 6, 12, C_ACCENT);
    char cnt[12];
    snprintf(cnt, sizeof cnt, "%u/62", in_len);
    txt(312 - (int)gfx_GetStringWidth(cnt), 56, cnt, C_DIM);

    for (int r = 0; r < 4; r++)
        for (int c = 0; c < 10; c++) {
            bool sel = (in_r == r && in_c == c);
            int x = 10 + c * 30, y = 70 + r * 26;
            rfill(x, y, 28, 23, sel ? C_ACCENT : C_PANEL2);
            char s[2] = { layers[in_layer][r][c], 0 };
            txtc(x + 14, y + 8, s, sel ? C_WHITE : C_TEXT);
        }
    static const char *const names[4] = { "", "space", "del", "go" };
    for (int k = 0; k < 4; k++) {
        int x = 10 + bottom_start[k] * 30, w = bottom_width[k] * 30 - 2, y = 174;
        bool sel = (in_r == 4 && bottom_index(in_c) == k);
        rfill(x, y, w, 23, sel ? C_ACCENT : (k == 3 ? C_ACCENT_D : C_PANEL2));
        txtc(x + w / 2, y + 8, k == 0 ? layer_name[in_layer] : names[k], sel || k == 3 ? C_WHITE : C_TEXT);
    }
    softbar(layer_name[(in_layer + 1) % 3], "Space", "Del", "Clear", "Go");
}

static void input_start(const char *prompt, input_t target, uint8_t tile) {
    ret_state = state;
    state = ST_INPUT;
    scpy(in_prompt, sizeof in_prompt, prompt);
    in_buf[0] = 0;
    in_len = 0;
    in_layer = 0;
    in_r = 1;
    in_c = 4;
    in_target = target;
    in_tile = tile;
    dirty = true;
}

static void input_append(char c) {
    if (in_len < sizeof in_buf - 2) {
        in_buf[in_len++] = c;
        in_buf[in_len] = 0;
        dirty = true;
    }
}

static void input_back(void) {
    if (in_len) { in_buf[--in_len] = 0; dirty = true; }
}

static void input_submit(void) {
    if (!in_len) { state = ret_state; dirty = true; return; }
    char b[96];
    if (in_target == IN_URL) snprintf(b, sizeof b, "G %s", in_buf);
    else snprintf(b, sizeof b, "O %u %s", in_tile, in_buf);
    state = ret_state;
    cmd(b);
}

static void input_press(void) {
    if (in_r < 4) { input_append(layers[in_layer][in_r][in_c]); return; }
    switch (bottom_index(in_c)) {
    case 0: in_layer = (uint8_t)((in_layer + 1) % 3); dirty = true; break;
    case 1: input_append(' '); break;
    case 2: input_back(); break;
    default: input_submit(); break;
    }
}

static void input_key(ui_key_t k) {
    switch (k) {
    case K_UP:    in_r = (uint8_t)((in_r + 4) % 5); break;
    case K_DOWN:  in_r = (uint8_t)((in_r + 1) % 5); break;
    case K_LEFT:
        if (in_r == 4) in_c = bottom_start[(bottom_index(in_c) + 3) % 4];
        else in_c = (uint8_t)((in_c + 9) % 10);
        break;
    case K_RIGHT:
        if (in_r == 4) in_c = bottom_start[(bottom_index(in_c) + 1) % 4];
        else in_c = (uint8_t)((in_c + 1) % 10);
        break;
    case K_ENTER: input_press(); break;
    case K_YEQU:  in_layer = (uint8_t)((in_layer + 1) % 3); break;
    case K_WINDOW: input_append(' '); break;
    case K_ZOOM: case K_DEL: input_back(); break;
    case K_TRACE: in_buf[0] = 0; in_len = 0; break;
    case K_GRAPH: input_submit(); break;
    case K_CLEAR:
        if (in_len) { in_buf[0] = 0; in_len = 0; }
        else state = ret_state;
        break;
    default: break;
    }
    dirty = true;
}

/* --------------------------------------------------------------------- keys */
static void ensure_visible(void) {
    if (sel_span < 0) return;
    uint16_t ln = spans[sel_span].line;
    if (ln < top) top = ln >= 2 ? (uint16_t)(ln - 2) : 0;
    else if (ln >= top + VIS) top = (uint16_t)(ln - VIS / 2);
    uint16_t max_top = nrows > VIS ? (uint16_t)(nrows - VIS) : 0;
    if (top > max_top) top = max_top;
}

static void scroll_to(int t, bool from_top) {
    uint16_t max_top = nrows > VIS ? (uint16_t)(nrows - VIS) : 0;
    if (t < 0) t = 0;
    if (t > max_top) t = max_top;
    top = (uint16_t)t;
    if (sel_span < 0 || spans[sel_span].line < top || spans[sel_span].line >= top + VIS)
        sel_span = from_top ? first_visible_span() : last_visible_span();
}

static void page_key(ui_key_t k) {
    switch (k) {
    case K_DOWN:
        if (sel_span < 0) {
            int16_t v = first_visible_span();
            if (v >= 0) sel_span = v; else scroll_to(top + 1, true);
        } else if (sel_span + 1 < (int)nspans && spans[sel_span + 1].line < top + VIS) {
            sel_span++;
        } else {
            scroll_to(top + 1, true);
        }
        break;
    case K_UP:
        if (sel_span < 0) {
            int16_t v = last_visible_span();
            if (v >= 0) sel_span = v; else scroll_to(top - 1, false);
        } else if (sel_span > 0 && spans[sel_span - 1].line >= top) {
            sel_span--;
        } else {
            scroll_to(top - 1, false);
        }
        break;
    case K_PLUS:  scroll_to(top + VIS - 1, true); break;
    case K_MINUS: scroll_to(top - (VIS - 1), true); break;
    case K_ENTER: case K_RIGHT:
        if (sel_span >= 0) cmd_n("L", spans[sel_span].n);
        break;
    case K_LEFT: case K_WINDOW: cmd("Z"); break;
    case K_YEQU: input_start("Go to address", IN_URL, 0); break;
    case K_ZOOM: tx("B+"); break;
    case K_TRACE: cmd("F"); break;
    case K_GRAPH: case K_CLEAR: case K_MODE: state = ST_HOME; break;
    default: break;
    }
    ensure_visible();
}

static void tile_open(uint8_t i) {
    const tile_t *t = &tiles[i];
    switch (t->kind) {
    case 'B': list_kind = 'B'; cmd("B?"); break;
    case 'Y': list_kind = 'Y'; cmd("Y?"); break;
    case 'A': cmd("M"); break;
    case 'U': input_start(t->prompt[0] ? t->prompt : "Go to address", IN_URL, 0); break;
    default:
        if (t->prompt[0]) input_start(t->prompt, IN_TILE, i);
        else cmd_n("O", i);
        break;
    }
}

static void home_key(ui_key_t k) {
    switch (k) {
    case K_LEFT:  if (tile_sel > 0) tile_sel--; break;
    case K_RIGHT: if (tile_sel + 1 < ntiles) tile_sel++; break;
    case K_UP:    if (tile_sel >= 4) tile_sel = (uint8_t)(tile_sel - 4); break;
    case K_DOWN:  if (tile_sel + 4 < ntiles) tile_sel = (uint8_t)(tile_sel + 4); break;
    case K_ENTER: if (ntiles) tile_open(tile_sel); break;
    case K_YEQU:  input_start("Go to address", IN_URL, 0); break;
    case K_WINDOW: list_kind = 'Y'; cmd("Y?"); break;
    case K_ZOOM:  list_kind = 'B'; cmd("B?"); break;
    case K_TRACE: cmd("M"); break;
    case K_GRAPH: case K_CLEAR: quit_req = true; break;
    default: break;
    }
}

static void list_key(ui_key_t k) {
    char c[4] = { list_kind, 0, 0, 0 };
    char b[24];
    switch (k) {
    case K_UP:   if (list_sel > 0) list_sel--; break;
    case K_DOWN: if (list_sel + 1 < nlist) list_sel++; break;
    case K_ENTER: case K_YEQU: case K_RIGHT:
        if (nlist) { c[1] = 'O'; snprintf(b, sizeof b, "%c%c %u", c[0], 'O', list_sel); cmd(b); }
        break;
    case K_WINDOW: case K_DEL:
        if (nlist) { snprintf(b, sizeof b, "%cD %u", c[0], list_sel); cmd(b); }
        break;
    case K_GRAPH: case K_CLEAR: case K_LEFT: state = have_page ? ST_PAGE : ST_HOME; if (k == K_GRAPH) state = ST_HOME; break;
    default: break;
    }
}

/* ------------------------------------------------------------ public: input */
void ui_init(void (*send)(const char *line), const char *host) {
    g_send = send;
    g_host = host;
    gfx_SetPalette(palette, sizeof palette, 0);
    gfx_SetTextBGColor(255);
    gfx_SetTextTransparentColor(255);
    gfx_SetTextScale(1, 1);
    state = ST_CONNECT;
    dirty = true;
}

void ui_set_link(bool up) {
    if (up == usb_up) return;
    usb_up = up;
    if (!up) {
        ready = false;
        busy = false;
        if (state != ST_INPUT) state = ST_CONNECT;
        else ret_state = ST_CONNECT;
    }
    dirty = true;
}

void ui_key(ui_key_t k) {
    if (k == K_NONE) return;
    dirty = true;
    switch (state) {
    case ST_CONNECT: if (k == K_GRAPH || k == K_CLEAR) quit_req = true; break;
    case ST_HOME:  home_key(k); break;
    case ST_PAGE:  page_key(k); break;
    case ST_LIST:  list_key(k); break;
    case ST_INPUT: input_key(k); break;
    }
}

void ui_char(char c) {
    if (state == ST_INPUT && c >= 32 && c < 127) input_append(c);
}

void ui_set_alpha(uint8_t m) { if (m != alpha_mode) { alpha_mode = m; dirty = true; } }
bool ui_typing(void) { return state == ST_INPUT; }
bool ui_dirty(void) { return dirty; }
bool ui_wants_quit(void) { return quit_req; }
bool ui_ready(void) { return ready; }

void ui_tick(void) {
    frame++;
    if (toast_ttl) { toast_ttl--; dirty = true; }
    if (busy) {
        if (++busy_frames > 900) { busy = false; set_toast("Timed out", C_BAD); }
        if (frame % 6 == 0) dirty = true;
    }
    if (state == ST_INPUT && frame % 12 == 0) dirty = true;
    if (state == ST_CONNECT && frame % 10 == 0) dirty = true;
}

/* ------------------------------------------------------ public: from bridge */
static long num(const char *s, const char **end) {
    char *e;
    long v = strtol(s, &e, 10);
    if (end) *end = e;
    return v;
}

static void finish_build(void) {
    switch (building) {
    case B_TILES:
        if (tile_sel >= ntiles) tile_sel = 0;
        if (ready && state == ST_CONNECT) state = ST_HOME;
        break;
    case B_PAGE:
        have_page = true;
        top = 0;
        sel_span = first_visible_span();
        state = ST_PAGE;
        break;
    case B_LIST:
        list_sel = 0;
        state = ST_LIST;
        break;
    default: break;
    }
    building = B_NONE;
}

void ui_message(const char *s) {
    if (!s[0]) return;
    dirty = true;
    const char *rest = s[1] == ' ' ? s + 2 : s + 1;
    switch (s[0]) {
    case 'V':
        ready = true;
        if (ntiles && state == ST_CONNECT) state = ST_HOME;
        break;
    case 'H':
        building = B_TILES;
        ntiles = 0;
        break;
    case 'I':
        if (building == B_TILES && ntiles < UI_MAX_TILES && rest[0] && rest[1] == 0) break;
        if (building == B_TILES && ntiles < UI_MAX_TILES && rest[0] && rest[1]) {
            tile_t *t = &tiles[ntiles];
            t->kind = rest[0];
            t->glyph = rest[1];
            const char *p1 = strchr(rest, '|');
            if (p1) {
                const char *p2 = strchr(p1 + 1, '|');
                if (p2) {
                    size_t n = (size_t)(p2 - (p1 + 1));
                    if (n > sizeof t->prompt - 1) n = sizeof t->prompt - 1;
                    memcpy(t->prompt, p1 + 1, n);
                    t->prompt[n] = 0;
                    scpy(t->label, sizeof t->label, p2 + 1);
                    ntiles++;
                }
            }
        }
        break;
    case 'T':
        building = B_PAGE;
        nrows = 0;
        nspans = 0;
        page_url[0] = 0;
        scpy(page_title, sizeof page_title, rest);
        break;
    case 'U':
        scpy(page_url, sizeof page_url, rest);
        break;
    case 'R':
        if (building == B_PAGE && nrows < UI_MAX_LINES) {
            row_t *r = &rows[nrows++];
            r->style = rest[0] ? rest[0] : ' ';
            scpy(r->text, sizeof r->text, rest[0] ? rest + 1 : "");
        }
        break;
    case 'L':
        if (building == B_PAGE && nspans < UI_MAX_SPANS) {
            const char *p;
            long line = num(rest, &p), c0 = num(p, &p), c1 = num(p, &p), n = num(p, &p);
            if (line >= 0 && line < UI_MAX_LINES && c0 >= 0 && c1 > c0 && c1 <= 255) {
                span_t *sp = &spans[nspans++];
                sp->line = (uint16_t)line;
                sp->c0 = (uint8_t)c0;
                sp->c1 = (uint8_t)c1;
                sp->n = (uint8_t)n;
            }
        }
        break;
    case 'A':
        building = B_LIST;
        nlist = 0;
        scpy(list_title, sizeof list_title, rest);
        break;
    case 'K':
        if (building == B_LIST && nlist < UI_MAX_LIST) {
            const char *p;
            num(rest, &p);
            if (*p == ' ') p++;
            scpy(list_items[nlist++], sizeof list_items[0], p);
        }
        break;
    case 'E':
        finish_build();
        busy = false;
        break;
    case 'S':
        set_toast(rest, C_GOOD);
        break;
    case 'X':
        set_toast(rest, C_BAD);
        building = B_NONE;
        busy = false;
        break;
    default: break;
    }
}

void ui_draw(void) {
    switch (state) {
    case ST_CONNECT: draw_connect(); break;
    case ST_HOME:    draw_home(); break;
    case ST_PAGE:    draw_page(); break;
    case ST_LIST:    draw_list(); break;
    case ST_INPUT:   draw_input(); break;
    }
    draw_toast();
    gfx_SwapDraw();
    dirty = false;
}
