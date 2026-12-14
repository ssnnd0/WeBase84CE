/*
 * WEBCALC: web browser for the TI-84 Plus CE over USB serial.
 * The calculator acts as a USB serial device. The bridge page (Chrome/Edge,
 * Web Serial) does the networking and sends text back. See ui.h for the protocol.
 */
#include <srldrvce.h>

#include <graphx.h>
#include <keypadc.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <sys/timers.h>
#include <tice.h>

#include "ui.h"

/* host shown on the connect screen: make BRIDGE=myproject.web.app */
#ifndef BRIDGE_HOST
#define BRIDGE_HOST your-project.web.app
#endif
#define STR_(x) #x
#define STR(x) STR_(x)
#define BRIDGE_URL STR(BRIDGE_HOST)

static srl_device_t srl;
static bool has_srl;
static uint8_t srl_buf[512];

/* ---- transmit queue: whole lines, drained as the USB buffer allows ---- */
#define TXQ 1024
static char txq[TXQ];
static uint16_t tx_head, tx_tail;

static void queue_line(const char *s) {
    size_t n = strlen(s);
    if (n > 120) n = 120;
    uint16_t used = (uint16_t)((tx_head - tx_tail) & (TXQ - 1));
    if (n + 1 > (size_t)(TXQ - 1 - used)) return; /* full: drop */
    for (size_t i = 0; i < n; i++) { txq[tx_head] = s[i]; tx_head = (uint16_t)((tx_head + 1) & (TXQ - 1)); }
    txq[tx_head] = '\n';
    tx_head = (uint16_t)((tx_head + 1) & (TXQ - 1));
}

static void pump_tx(void) {
    if (!has_srl) return;
    while (tx_tail != tx_head) {
        uint8_t chunk[32];
        size_t n = 0;
        uint16_t t = tx_tail;
        while (t != tx_head && n < sizeof chunk) { chunk[n++] = (uint8_t)txq[t]; t = (uint16_t)((t + 1) & (TXQ - 1)); }
        int w = (int)srl_Write(&srl, chunk, n);
        if (w <= 0) break;
        tx_tail = (uint16_t)((tx_tail + (uint16_t)w) & (TXQ - 1));
        if ((size_t)w < n) break;
    }
}

/* ---- receive: assemble lines ---- */
static char rx_line[128];
static uint8_t rx_len;
static bool rx_skip;

static void pump_rx(void) {
    if (!has_srl) return;
    char buf[64];
    int n = (int)srl_Read(&srl, buf, sizeof buf);
    if (n < 0) { has_srl = false; ui_set_link(false); return; }
    for (int i = 0; i < n; i++) {
        char c = buf[i];
        if (c == '\r') continue;
        if (c == '\n') {
            if (!rx_skip && rx_len) { rx_line[rx_len] = 0; ui_message(rx_line); }
            rx_len = 0;
            rx_skip = false;
        } else if (rx_len < sizeof rx_line - 1) {
            rx_line[rx_len++] = c;
        } else {
            rx_skip = true; /* overlong line: discard */
        }
    }
}

/* ---- USB ---- */
static usb_error_t usb_event(usb_event_t event, void *data, usb_callback_data_t *cb) {
    usb_error_t err = srl_UsbEventCallback(event, data, cb);
    if (err != USB_SUCCESS) return err;

    if (event == USB_DEVICE_CONNECTED_EVENT && !(usb_GetRole() & USB_ROLE_DEVICE))
        usb_ResetDevice(data);

    if (event == USB_HOST_CONFIGURE_EVENT ||
        (event == USB_DEVICE_ENABLED_EVENT && !(usb_GetRole() & USB_ROLE_DEVICE))) {
        /* host mode: another serial device is plugged into us */
    }
    if (event == USB_DEVICE_ENABLED_EVENT || event == USB_HOST_CONFIGURE_EVENT) {
        if (has_srl) return USB_SUCCESS;
        usb_device_t dev = (event == USB_HOST_CONFIGURE_EVENT)
                               ? usb_FindDevice(NULL, NULL, USB_SKIP_HUBS) : data;
        if (!dev) return USB_SUCCESS;
        if (srl_Open(&srl, dev, srl_buf, sizeof srl_buf, SRL_INTERFACE_ANY, 115200) == SRL_SUCCESS) {
            has_srl = true;
            rx_len = 0;
            rx_skip = false;
            tx_head = tx_tail = 0;
            ui_set_link(true);
        }
    }
    if (event == USB_DEVICE_DISCONNECTED_EVENT || event == USB_DEVICE_DISABLED_EVENT) {
        if (has_srl) { srl_Close(&srl); has_srl = false; }
        ui_set_link(false);
    }
    return USB_SUCCESS;
}

/* ---- keys ---- */
typedef struct { uint8_t grp, bit; ui_key_t key; char alpha; char plain; } kmap_t;

/* grp is the kb_Data index, bit the position in it */
static const kmap_t kmap[] = {
    { 1, 0, K_GRAPH, 0, 0 }, { 1, 1, K_TRACE, 0, 0 }, { 1, 2, K_ZOOM, 0, 0 },
    { 1, 3, K_WINDOW, 0, 0 }, { 1, 4, K_YEQU, 0, 0 }, { 1, 6, K_MODE, 0, 0 },
    { 1, 7, K_DEL, 0, 0 },
    { 2, 0, K_NONE, '?', '-' }, { 2, 1, K_NONE, 'X', 0 }, { 2, 2, K_NONE, 'S', 0 },
    { 2, 3, K_NONE, 'N', 0 }, { 2, 4, K_NONE, 'I', 0 }, { 2, 5, K_NONE, 'D', 0 },
    { 2, 6, K_NONE, 'A', 0 },
    { 3, 0, K_NONE, ' ', '0' }, { 3, 1, K_NONE, 'Y', '1' }, { 3, 2, K_NONE, 'T', '4' },
    { 3, 3, K_NONE, 'O', '7' }, { 3, 4, K_NONE, 'J', ',' }, { 3, 5, K_NONE, 'E', 0 },
    { 3, 6, K_NONE, 'B', 0 },
    { 4, 0, K_NONE, ':', '.' }, { 4, 1, K_NONE, 'Z', '2' }, { 4, 2, K_NONE, 'U', '5' },
    { 4, 3, K_NONE, 'P', '8' }, { 4, 4, K_NONE, 'K', '(' }, { 4, 5, K_NONE, 'F', 0 },
    { 4, 6, K_NONE, 'C', 0 },
    { 5, 0, K_NONE, '?', '-' }, { 5, 1, K_NONE, 'Y', '3' }, { 5, 2, K_NONE, 'V', '6' },
    { 5, 3, K_NONE, 'Q', '9' }, { 5, 4, K_NONE, 'L', ')' }, { 5, 5, K_NONE, 'G', 0 },
    { 6, 0, K_ENTER, 0, 0 }, { 6, 1, K_PLUS, 'W', '+' }, { 6, 2, K_MINUS, 'W', '-' },
    { 6, 3, K_NONE, 'R', '*' }, { 6, 4, K_NONE, 'M', '/' }, { 6, 5, K_NONE, 'H', '^' },
    { 6, 6, K_CLEAR, 0, 0 },
    { 7, 0, K_DOWN, 0, 0 }, { 7, 1, K_LEFT, 0, 0 }, { 7, 2, K_RIGHT, 0, 0 }, { 7, 3, K_UP, 0, 0 },
};
#define NKEYS (sizeof kmap / sizeof kmap[0])

static uint8_t down_prev[8], down_now[8];
static uint8_t hold[NKEYS];
static uint8_t alpha_state;           /* 0 off, 1 once, 2 lock */
static bool alpha_was, second_was;

static bool is_repeat_key(ui_key_t k) {
    return k == K_UP || k == K_DOWN || k == K_LEFT || k == K_RIGHT || k == K_PLUS || k == K_MINUS || k == K_DEL;
}

static void handle_keys(void) {
    kb_Scan();
    for (int g = 1; g < 8; g++) down_now[g] = kb_Data[g];

    /* alpha (group 2 bit 7): tap = once, 2nd then alpha = lock */
    bool alpha = (down_now[2] & kb_Alpha) != 0;
    bool second = (down_now[1] & kb_2nd) != 0;
    if (alpha && !alpha_was) {
        if (second || second_was) alpha_state = 2;
        else alpha_state = alpha_state == 0 ? 1 : 0;
        ui_set_alpha(alpha_state);
    }
    alpha_was = alpha;
    second_was = second;

    bool typing = ui_typing();
    for (unsigned i = 0; i < NKEYS; i++) {
        const kmap_t *m = &kmap[i];
        bool now = (down_now[m->grp] >> m->bit) & 1;
        bool was = (down_prev[m->grp] >> m->bit) & 1;
        if (!now) { hold[i] = 0; continue; }
        bool fire = !was;
        if (!fire && is_repeat_key(m->key)) {
            if (hold[i] < 255) hold[i]++;
            fire = hold[i] > 12 && (hold[i] % 3) == 0;
        }
        if (!fire) continue;
        if (typing && (m->alpha || m->plain)) {
            char c = 0;
            if (alpha_state) { c = m->alpha; if (alpha_state == 1) { alpha_state = 0; ui_set_alpha(0); } }
            else c = m->plain;
            /* the + and - keys are navigation too: plain mode types the symbol */
            if (c) { ui_char(c >= 'A' && c <= 'Z' ? (char)(c + 32) : c); continue; }
        }
        if (m->key != K_NONE) ui_key(m->key);
    }
    for (int g = 1; g < 8; g++) down_prev[g] = down_now[g];
}

int main(void) {
    const usb_standard_descriptors_t *desc = srl_GetCDCStandardDescriptors();
    if (usb_Init(usb_event, NULL, desc, USB_DEFAULT_INIT_FLAGS) != USB_SUCCESS) {
        usb_Cleanup();
        return 1;
    }

    gfx_Begin();
    ui_init(queue_line, BRIDGE_URL);

    timer_Disable(1);
    timer_Set(1, 0);
    timer_Enable(1, TIMER_32K, TIMER_NOINT, TIMER_UP);
    uint32_t last = timer_Get(1);
    uint16_t hello = 0;

    while (!ui_wants_quit()) {
        usb_HandleEvents();
        handle_keys();
        pump_rx();

        uint32_t t = timer_Get(1);
        if (t - last >= 32768u / 30u) {
            last = t;
            ui_tick();
            /* announce ourselves about once a second until the bridge answers */
            if (has_srl && !ui_ready() && ++hello >= 30) { hello = 0; queue_line("HI 1"); }
        }
        pump_tx();
        if (ui_dirty()) ui_draw();
    }

    gfx_End();
    if (has_srl) srl_Close(&srl);
    usb_Cleanup();
    return 0;
}
