// SPDX-License-Identifier: GPL-2.0
/*
 * mbp_iecs: talk to the Alpine Ridge per-port IECS mailbox (USB-C PD side) over the
 * Thunderbolt control channel, like macOS AppleHPMIECS/IOThunderboltIECSCommandQueue.
 *   IECS reg map (LC map): idx0 VID @+0, idx3 MODE @+3, idx8 CMD @+0x0e, idx9 DATA @+0xa1,
 *   relative to the LC block: 0x113 (port/LC 0), 0x213 (LC 1) in host router config space.
 * macOS AppleHPM::sleep sends 4CC "Slep" to every HPM before system sleep.
 * Usage: echo "r <side> <dw>" | "w <side> <dw> <val>" | "4cc <side> <lc> <ABCD>" > /sys/module/mbp_iecs/parameters/cmd
 *        cat /sys/module/mbp_iecs/parameters/last
 * side 1 = root port 00:01.1 (PEG1), side 2 = 00:01.2 (PEG2).
 */
#include <linux/module.h>
#include <linux/kprobes.h>
#include <linux/pci.h>
#include <linux/device.h>
#include <linux/mutex.h>
#include <linux/delay.h>
#include <linux/pm_runtime.h>
#include <linux/thunderbolt.h>
#include <linux/workqueue.h>
#include <linux/kref.h>
#if __has_include(<linux/hex.h>)
#include <linux/hex.h>	/* hex2bin moved out of kernel.h in 7.x */
#endif

#define TB_CFG_SWITCH 2
#define TB_CFG_PKG_ERROR 3
#define TB_CFG_PKG_PREPARE_TO_SLEEP 0x0d	/* macOS IOThunderboltConfigPrepareToSleepCommand */
#define LC_SX_CTRL 0x96
#define LC_SX_WAKE_MASK 0x7e			/* WOC WOD WODPC WODPD WOU4 WOP */
#define LC_SX_SLP BIT(31)

/* mirrors of drivers/thunderbolt/ctl.h (v6.19.10, unchanged in 7.3.8) */
struct ctl_pkg_m { struct tb_ctl *ctl; void *buffer; struct ring_frame frame; };
struct tb_cfg_result_m { u64 response_route; u32 response_port; int err; int tb_error; };
struct tb_cfg_request_m {
	struct kref kref;
	struct tb_ctl *ctl;
	const void *request;
	size_t request_size;
	int request_type;
	void *response;
	size_t response_size;
	int response_type;
	size_t npackets;
	bool (*match)(const struct tb_cfg_request_m *req, const struct ctl_pkg_m *pkg);
	bool (*copy)(struct tb_cfg_request_m *req, const struct ctl_pkg_m *pkg);
	void (*callback)(void *callback_data);
	void *callback_data;
	unsigned long flags;
	struct work_struct work;
	struct tb_cfg_result_m result;
	struct list_head list;
};
typedef struct tb_cfg_request_m *(*req_alloc_fn)(void);
typedef void (*req_put_fn)(struct tb_cfg_request_m *);
typedef struct tb_cfg_result_m (*req_sync_fn)(struct tb_ctl *, struct tb_cfg_request_m *, int);
static req_alloc_fn p_alloc;
static req_put_fn p_put;
static req_sync_fn p_sync;
static u32 pts_resp[8];
static u32 pts_eof, pts_size;
struct tb_ctl;
/* 2nd field: struct pci_dev *pdev up to 6.19, struct device *dev (= &pdev->dev) in 7.x */
struct tb_nhi_m { spinlock_t lock; void *pdev_or_dev; };
struct tb_m { struct device dev; struct mutex lock; struct tb_nhi_m *nhi; struct tb_ctl *ctl; };
struct tb_ctl_m { struct tb_nhi_m *nhi; };

typedef int (*cfg_fn)(struct tb_ctl *, void *, u64, u32, int, u32, u32);
static cfg_fn p_read, p_write;
static char last[256];

static void *ksym(const char *name)
{
	struct kprobe kp = { .symbol_name = name };
	void *a;
	if (register_kprobe(&kp) < 0)
		return NULL;
	a = kp.addr;
	unregister_kprobe(&kp);
	return a;
}

static int is_domain(struct device *d, const void *data)
{
	return !strncmp(dev_name(d), "domain", 6);
}

/* find struct tb for a side, with sanity checks on the guessed layout */
static struct tb_m *get_tb(int side)
{
	struct pci_dev *rp, *pdev = NULL;
	struct device *dd = NULL;
	struct tb_m *tb;
	rp = pci_get_domain_bus_and_slot(0, 0, PCI_DEVFN(1, side));
	if (!rp || !rp->subordinate) { pci_dev_put(rp); return NULL; }
	while ((pdev = pci_get_class(PCI_CLASS_SYSTEM_OTHER << 8, pdev))) {
		if (pdev->vendor == PCI_VENDOR_ID_INTEL &&
		    pdev->bus->number > rp->subordinate->number &&
		    pdev->bus->number <= rp->subordinate->busn_res.end) {
			dd = device_find_child(&pdev->dev, NULL, is_domain);
			if (dd)
				break;
		}
	}
	pci_dev_put(rp);
	if (!dd) { pci_dev_put(pdev); return NULL; }
	tb = container_of(dd, struct tb_m, dev);
	if (!tb->nhi || !tb->ctl || (tb->nhi->pdev_or_dev != pdev && tb->nhi->pdev_or_dev != &pdev->dev) ||
	    ((struct tb_ctl_m *)tb->ctl)->nhi != tb->nhi) {
		pr_err("mbp_iecs: struct tb layout check failed\n");
		put_device(dd); pci_dev_put(pdev);
		return NULL;
	}
	pci_dev_put(pdev);
	return tb; /* holds ref on dd */
}

static int rd(struct tb_m *tb, u32 off, u32 *v) { return p_read(tb->ctl, v, 0, 0, TB_CFG_SWITCH, off, 1); }
static int wr(struct tb_m *tb, u32 off, u32 v) { return p_write(tb->ctl, &v, 0, 0, TB_CFG_SWITCH, off, 1); }

/*
 * PPS mailbox (IOThunderboltIECSCommandQueue::ppsAccessSync, Alpine Ridge), per LC block base:
 *   +0x74..+0x83 data (64 bytes), +0x84 key ("PPSW"/"PPSR", cleared by fw when done),
 *   +0x85 (reg << 16) | (len << 8), +0x26 bit0 doorbell, +0x88 status (low byte 2 = ok, 1 = err;
 *   bits 15:8 = bytes read). Gives access to the TI PD controller registers behind that port.
 */
#define PPSW 0x57535050
#define PPSR 0x52535050
static int pps(struct tb_m *tb, u32 base, bool write, u8 reg, u8 *buf, u32 len, u32 *st)
{
	u32 d[16] = {}, v;
	int r, i;
	if (len > 64) return -EINVAL;
	if ((r = rd(tb, base + 0x84, &v))) return r;
	if (v) { snprintf(last, sizeof(last), "pps busy: key %#x", v); return -EBUSY; }
	if ((r = wr(tb, base + 0x84, write ? PPSW : PPSR))) return r;
	if (write) {
		memcpy(d, buf, len);
		for (i = 0; i < 16; i++)
			if ((r = wr(tb, base + 0x74 + i, d[i]))) return r;
	}
	if ((r = wr(tb, base + 0x85, (reg << 16) | ((len << 8) & 0xffff)))) return r;
	if ((r = rd(tb, base + 0x26, &v)) || (r = wr(tb, base + 0x26, v | 1))) return r;
	for (i = 0; i < 1000; i++) {
		if ((r = rd(tb, base + 0x84, &v))) return r;
		if (!v) break;
		usleep_range(500, 600);
	}
	if (v) return -ETIMEDOUT;
	if ((r = rd(tb, base + 0x88, st))) return r;
	if ((*st & 0xff) != 2) return -EIO;
	if (!write) {
		for (i = 0; i < 16; i++)
			if ((r = rd(tb, base + 0x74 + i, &d[i]))) return r;
		memcpy(buf, d, len);
	}
	return 0;
}

static void hexs(char *o, size_t n, const u8 *b, u32 len)
{
	u32 i; size_t k = 0;
	for (i = 0; i < len && k + 3 < n; i++) k += scnprintf(o + k, n - k, "%02x", b[i]);
}

/* TI 4CC: write CMD1 (reg 8), wait, poll until 0 (done) or "!CMD" (unknown/rejected) */
static int do_4cc(struct tb_m *tb, u32 base, const char *cc)
{
	u8 b[4]; u32 st, v = 0; int r, i;
	if (strlen(cc) != 4) return -EINVAL;
	if ((r = pps(tb, base, false, 8, b, 4, &st))) return r;
	memcpy(&v, b, 4);
	if (v) { snprintf(last, sizeof(last), "4cc: CMD1 busy %#x", v); return -EBUSY; }
	memcpy(b, cc, 4);
	if ((r = pps(tb, base, true, 8, b, 4, &st))) return r;
	msleep(5);
	for (i = 0; i < 1000; i++) {
		if ((r = pps(tb, base, false, 8, b, 4, &st))) return r;
		memcpy(&v, b, 4);
		if (v == 0 || v == 0x444d4321) break;
		usleep_range(100, 200);
	}
	snprintf(last, sizeof(last), "4cc %s @LC%#x: CMD1 %#x after %d polls%s", cc, base, v, i,
		 v == 0 ? " (done)" : v == 0x444d4321 ? " (!CMD)" : " (timeout)");
	pr_info("mbp_iecs: %s\n", last);
	return v == 0 ? 0 : -EIO;
}

/* PREPARE_TO_SLEEP to route 0: payload route_hi, route_lo, data (tb_ctl_tx byte-swaps + adds CRC) */
static bool pts_match(const struct tb_cfg_request_m *req, const struct ctl_pkg_m *pkg)
{
	const u32 *b = pkg->buffer;
	if (pkg->frame.eof != TB_CFG_PKG_PREPARE_TO_SLEEP && pkg->frame.eof != TB_CFG_PKG_ERROR)
		return false;
	return pkg->frame.size >= 8 && (b[0] & 0x3fffff) == 0 && b[1] == 0;
}
static bool pts_copy(struct tb_cfg_request_m *req, const struct ctl_pkg_m *pkg)
{
	u32 n = min_t(u32, pkg->frame.size, sizeof(pts_resp));
	pts_eof = pkg->frame.eof;
	pts_size = pkg->frame.size;
	memset(pts_resp, 0, sizeof(pts_resp));
	memcpy(pts_resp, pkg->buffer, n);
	req->result.err = pts_eof == TB_CFG_PKG_ERROR ? 1 : 0;
	return true;
}
static int do_pts(struct tb_m *tb, u32 data, char *o, size_t on)
{
	static u32 preq[3];
	struct tb_cfg_request_m *req;
	struct tb_cfg_result_m res;
	if (!p_alloc || !p_put || !p_sync) return -ENOENT;
	if (!(req = p_alloc())) return -ENOMEM;
	preq[0] = 0; preq[1] = 0; preq[2] = data;
	pts_eof = pts_size = 0;
	req->match = pts_match;
	req->copy = pts_copy;
	req->request = preq;
	req->request_size = sizeof(preq);
	req->request_type = TB_CFG_PKG_PREPARE_TO_SLEEP;
	req->response = pts_resp;
	req->response_size = sizeof(pts_resp);
	req->response_type = TB_CFG_PKG_PREPARE_TO_SLEEP;
	res = p_sync(tb->ctl, req, 1000);
	p_put(req);
	scnprintf(o, on, "pts data %#x: err %d eof %#x size %u resp %08x %08x %08x %08x",
		  data, res.err, pts_eof, pts_size, pts_resp[0], pts_resp[1], pts_resp[2], pts_resp[3]);
	pr_info("mbp_iecs: %s\n", o);
	return res.err < 0 ? res.err : res.err ? -EIO : 0;
}

/* macOS IOThunderboltSwitchLC::sendPrepareToSleepMessageToMicro + lateSleepPhase3 for the host router
 * fl (test variants, 0 = macOS order): 1 = no SLP on LC0, 2 = no SLP on LC1, 4 = LC1 before LC0,
 * 8 = no PREPARE_TO_SLEEP, 0x10 = leave wake bits alone */
static int do_sleep(struct tb_m *tb, int side, u32 fl)
{
	u32 v[2] = {}, w[2] = {}, base;
	int r = 0, j, i, k;
	char p[160] = "";
	for (j = 0; j < 2 && !r; j++) {
		i = (fl & 4) ? 1 - j : j;
		base = (i ? 0x213 : 0x113) + LC_SX_CTRL;
		if ((r = rd(tb, base, &v[i]))) break;
		w[i] = (fl & 0x10) ? v[i] : v[i] & ~LC_SX_WAKE_MASK;
		if (w[i] != v[i] && (r = wr(tb, base, w[i]))) break;
		if (!(fl & (i ? 2 : 1))) r = wr(tb, base, w[i] | LC_SX_SLP);
	}
	k = scnprintf(last, sizeof(last), "side %d sleep fl %#x: LC0 %#x->%#x LC1 %#x->%#x |SLP (%d)",
		      side, fl, v[0], w[0], v[1], w[1], r);
	pr_info("mbp_iecs: %s\n", last);
	if (r || (fl & 8)) return r;
	r = do_pts(tb, 0, p, sizeof(p));
	scnprintf(last + k, sizeof(last) - k, "; %s", p);
	msleep(10);
	return r;
}

static int cmd_set(const char *val, const struct kernel_param *kp)
{
	char op[8] = "", cc[136] = "";
	int side = 0, n, r;
	u32 a = 0, b = 0, reg = 0, st = 0;
	u8 buf[64];
	struct tb_m *tb;
	n = sscanf(val, "%7s %d %i %135s", op, &side, &a, cc);
	if (n < 3 || side < 1 || side > 2) return -EINVAL;
	if (!(tb = get_tb(side))) { snprintf(last, sizeof(last), "side %d: no domain", side); return -ENODEV; }
	r = pm_runtime_get_sync(&tb->dev);
	if (r < 0) goto out;
	mutex_lock(&tb->lock);
	if (!strcmp(op, "r")) {
		r = rd(tb, a, &b);
		snprintf(last, sizeof(last), "side %d r %#x = %#x (%d)", side, a, b, r);
	} else if (!strcmp(op, "w") && n == 4) {
		r = kstrtou32(cc, 0, &b);
		if (!r) r = wr(tb, a, b);
		snprintf(last, sizeof(last), "side %d w %#x %#x (%d)", side, a, b, r);
	} else if (!strcmp(op, "4cc") && n == 4 && a <= 1) {
		r = do_4cc(tb, a ? 0x213 : 0x113, cc);
	} else if (!strcmp(op, "pr") && n == 4 && a <= 1 && sscanf(cc, "%i:%u", &reg, &b) == 2 && b <= 64) {
		/* pr <side> <lc> <reg>:<len> */
		r = pps(tb, a ? 0x213 : 0x113, false, reg, buf, b, &st);
		n = scnprintf(last, sizeof(last), "side %d lc %u reg %#x len %u st %#x (%d): ", side, a, reg, b, st, r);
		if (!r) hexs(last + n, sizeof(last) - n, buf, b);
	} else if (!strcmp(op, "pw") && n == 4 && a <= 1 && sscanf(cc, "%i:", &reg) == 1 && strchr(cc, ':')) {
		/* pw <side> <lc> <reg>:<hexbytes> */
		const char *h = strchr(cc, ':') + 1;
		b = strlen(h) / 2;
		r = (b == 0 || b > 64 || hex2bin(buf, h, b)) ? -EINVAL :
			pps(tb, a ? 0x213 : 0x113, true, reg, buf, b, &st);
		snprintf(last, sizeof(last), "side %d lc %u wrote reg %#x len %u st %#x (%d)", side, a, reg, b, st, r);
	} else if (!strcmp(op, "pts")) {
		/* pts <side> <data> */
		r = do_pts(tb, a, last, sizeof(last));
	} else if (!strcmp(op, "sleep")) {
		/* sleep <side> <flags> : wake bits off + SLP on both LCs, then PREPARE_TO_SLEEP */
		r = do_sleep(tb, side, a);
	} else
		r = -EINVAL;
	mutex_unlock(&tb->lock);
out:
	pm_runtime_mark_last_busy(&tb->dev);
	pm_runtime_put_autosuspend(&tb->dev);
	put_device(&tb->dev);
	return r < 0 ? r : 0;
}
static const struct kernel_param_ops cmd_ops = { .set = cmd_set };
module_param_cb(cmd, &cmd_ops, NULL, 0200);
module_param_string(last, last, sizeof(last), 0444);

static int __init m_init(void)
{
	p_read = ksym("tb_cfg_read");
	p_write = ksym("tb_cfg_write");
	if (!p_read || !p_write) { pr_err("mbp_iecs: tb_cfg_read/write not found (thunderbolt loaded?)\n"); return -ENOENT; }
	p_alloc = ksym("tb_cfg_request_alloc");
	p_put = ksym("tb_cfg_request_put");
	p_sync = ksym("tb_cfg_request_sync");
	if (!p_alloc || !p_put || !p_sync)
		pr_warn("mbp_iecs: tb_cfg_request_* not found, pts/sleep disabled\n");
	return 0;
}
static void __exit m_exit(void) {}
module_init(m_init);
module_exit(m_exit);
MODULE_DESCRIPTION("MacBookPro13,x: Alpine Ridge IECS mailbox access over the Thunderbolt control channel");
MODULE_LICENSE("GPL");
MODULE_SOFTDEP("pre: thunderbolt");
