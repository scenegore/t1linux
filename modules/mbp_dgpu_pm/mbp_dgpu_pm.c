// SPDX-License-Identifier: GPL-2.0
/*
 * mbp_dgpu_pm: runtime-PM fixes for the PX (gmux-powered) Radeon on 2016 15" MacBook Pros.
 *
 * 1) fix_open: amdgpu's PX runtime suspend/resume sets drm switch_power_state=CHANGING for the whole
 *    transition, and drm_open() returns -EINVAL in that state. amdgpu_dm emits a hotplug uevent from
 *    inside the resume, so mutter (which closes idle secondary GPUs) reopens the card right then, gets
 *    EINVAL ("Failed to reopen ... InvalidArgs") and throws away the card's CRTCs/planes for the rest
 *    of the session: external monitors never work again. We set the state back to ON when the
 *    amdgpu_device_{suspend,resume} core starts, so an open just waits on the runtime-PM transition.
 * 2) s3_dc: keep a runtime-suspended (gmux powered-off) Radeon suspended through system sleep
 *    (direct-complete) instead of PCI remove/rescan, which mutter cannot follow. amdgpu sets
 *    DPM_FLAG_NO_DIRECT_COMPLETE for ATPX; we clear it, and we make amdgpu_device_prepare() a no-op
 *    for that call (switch_power_state=OFF) so it does not touch the powered-off GPU. After resume,
 *    pci_pm_complete() runtime-resumes it if the firmware powered it on.
 * 3) wait_ready: gmux switches the Radeon's power on and returns before the PCIe link is up, so the
 *    PCI core restores config space (BARs) into a device that still reads all-ones ("Unable to change
 *    power state from D3cold to D0, device inaccessible"). Up to 6.19 pci_restore_config_dword()
 *    retried the BAR writes 10x 1 ms, which happened to cover that; 7.x dropped the retry, the BARs
 *    are lost and ATOM asic_init hangs ("atombios stuck in loop", "amdgpu asic init failed").
 *    We swap amdgpu's dev_pm_ops for a copy whose runtime_resume/resume first wait (sleeping) until
 *    the Radeon answers config reads; amdgpu's own resume then reloads its saved PCI state.
 */
#include <linux/module.h>
#include <linux/kprobes.h>
#include <linux/pci.h>
#include <linux/pm_runtime.h>
#include <linux/delay.h>
#include <drm/drm_device.h>

static bool fix_open = true;
module_param(fix_open, bool, 0644);
MODULE_PARM_DESC(fix_open, "Keep switch_power_state=ON during PX runtime suspend/resume (no -EINVAL opens)");
static bool s3_dc = true;
module_param(s3_dc, bool, 0644);
MODULE_PARM_DESC(s3_dc, "Direct-complete a runtime-suspended Radeon across system sleep");
static unsigned int wait_ready_ms = 1000;
module_param(wait_ready_ms, uint, 0644);
MODULE_PARM_DESC(wait_ready_ms, "Max ms to wait for the Radeon to answer config reads before amdgpu resumes it (0 = off)");

static bool is_apple_dgpu(struct device *dev)
{
	struct pci_dev *p;
	if (!dev || !dev_is_pci(dev))
		return false;
	p = to_pci_dev(dev);
	return p->vendor == 0x1002 && p->subsystem_vendor == 0x106b;
}

/* amdgpu_device_suspend(struct drm_device *dev, bool) / amdgpu_device_resume(struct drm_device *dev, bool) */
static int core_pre(struct kprobe *kp, struct pt_regs *regs)
{
	struct drm_device *ddev = (struct drm_device *)regs->di;
	if (READ_ONCE(fix_open) && ddev && is_apple_dgpu(ddev->dev) &&
	    ddev->switch_power_state == DRM_SWITCH_POWER_CHANGING)
		ddev->switch_power_state = DRM_SWITCH_POWER_ON;
	return 0;
}
static struct kprobe kp_resume = { .symbol_name = "amdgpu_device_resume", .pre_handler = core_pre };
static struct kprobe kp_suspend = { .symbol_name = "amdgpu_device_suspend", .pre_handler = core_pre };

/* amdgpu_pmops_prepare(struct device *dev) */
struct prep_data { struct device *dev; bool faked; };
static int prep_entry(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct prep_data *d = (struct prep_data *)ri->data;
	struct device *dev = (struct device *)regs->di;
	struct drm_device *ddev;

	d->dev = NULL;
	d->faked = false;
	if (!READ_ONCE(s3_dc) || !is_apple_dgpu(dev))
		return 0;
	d->dev = dev;
	ddev = dev_get_drvdata(dev);
	if (ddev && pm_runtime_suspended(dev) &&
	    ddev->switch_power_state == DRM_SWITCH_POWER_DYNAMIC_OFF) {
		ddev->switch_power_state = DRM_SWITCH_POWER_OFF;
		d->faked = true;
	}
	return 0;
}
static int prep_ret(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	struct prep_data *d = (struct prep_data *)ri->data;
	struct drm_device *ddev;

	if (!d->dev)
		return 0;
	ddev = dev_get_drvdata(d->dev);
	if (d->faked && ddev && ddev->switch_power_state == DRM_SWITCH_POWER_OFF)
		ddev->switch_power_state = DRM_SWITCH_POWER_DYNAMIC_OFF;
	if (d->faked) {
		/* device_prepare() reads this flag after the callback returns */
		d->dev->power.driver_flags &= ~DPM_FLAG_NO_DIRECT_COMPLETE;
		pr_info("mbp_dgpu_pm: %s runtime-suspended, allowing direct-complete (prepare ret %ld)\n",
			dev_name(d->dev), (long)regs_return_value(regs));
	} else {
		pr_info("mbp_dgpu_pm: %s active at prepare, normal system suspend\n", dev_name(d->dev));
	}
	return 0;
}
static struct kretprobe krp_prep = {
	.kp.symbol_name = "amdgpu_pmops_prepare",
	.entry_handler = prep_entry,
	.handler = prep_ret,
	.data_size = sizeof(struct prep_data),
	.maxactive = 4,
};

/* 3) wait_ready: wrapped amdgpu dev_pm_ops */
static struct device_driver *amd_drv;
static const struct dev_pm_ops *orig_pm;
static struct dev_pm_ops wrap_pm;

static void wait_ready(struct device *dev, const char *what)
{
	struct pci_dev *p = to_pci_dev(dev);
	u32 want = (u32)p->device << 16 | p->vendor, id = ~0u;
	unsigned long t0 = jiffies;
	unsigned int ms = READ_ONCE(wait_ready_ms), polls = 0;

	if (!ms)
		return;
	for (;;) {
		pci_read_config_dword(p, PCI_VENDOR_ID, &id);
		if (id == want)
			break;
		if (time_after(jiffies, t0 + msecs_to_jiffies(ms))) {
			pci_warn(p, "mbp_dgpu_pm: %s: still not answering after %u ms (id %08x)\n", what, ms, id);
			return;
		}
		polls++;
		usleep_range(1000, 2000);
	}
	if (polls)
		pci_info(p, "mbp_dgpu_pm: %s: waited %u ms for link (%u polls)\n", what,
			 jiffies_to_msecs(jiffies - t0), polls);
}

static int wrap_runtime_resume(struct device *dev)
{
	if (is_apple_dgpu(dev))
		wait_ready(dev, "runtime resume");
	return orig_pm->runtime_resume(dev);
}
static int wrap_resume(struct device *dev)
{
	if (is_apple_dgpu(dev))
		wait_ready(dev, "resume");
	return orig_pm->resume(dev);
}

static void wrap_pm_ops(void)
{
	struct device_driver *drv = driver_find("amdgpu", &pci_bus_type);

	if (!drv || !drv->pm || orig_pm)
		return;
	orig_pm = drv->pm;
	wrap_pm = *orig_pm;
	if (orig_pm->runtime_resume)
		wrap_pm.runtime_resume = wrap_runtime_resume;
	if (orig_pm->resume)
		wrap_pm.resume = wrap_resume;
	amd_drv = drv;
	WRITE_ONCE(drv->pm, &wrap_pm);
}
static void unwrap_pm_ops(void)
{
	if (!orig_pm)
		return;
	if (amd_drv->pm == &wrap_pm)
		WRITE_ONCE(amd_drv->pm, orig_pm);
	orig_pm = NULL;
	amd_drv = NULL;
}

static bool armed;
static void arm(bool early)
{
	int r;
	if (armed)
		return;
	kp_resume.addr = kp_suspend.addr = NULL; kp_resume.flags = kp_suspend.flags = 0;
	krp_prep.kp.addr = NULL; krp_prep.kp.flags = 0;
	r = register_kprobe(&kp_resume);
	if (r) {
		if (early && r == -ENOENT)
			pr_info("mbp_dgpu_pm: waiting for amdgpu to load\n");
		else
			pr_err("mbp_dgpu_pm: kprobe resume: %d\n", r);
		return;
	}
	r = register_kprobe(&kp_suspend);
	if (r) { pr_err("mbp_dgpu_pm: kprobe suspend: %d\n", r); unregister_kprobe(&kp_resume); return; }
	r = register_kretprobe(&krp_prep);
	if (r) { pr_err("mbp_dgpu_pm: kretprobe prepare: %d\n", r); unregister_kprobe(&kp_suspend); unregister_kprobe(&kp_resume); return; }
	wrap_pm_ops();
	armed = true;
	pr_info("mbp_dgpu_pm: armed (fix_open=%d s3_dc=%d wait_ready=%s)\n", fix_open, s3_dc,
		orig_pm ? "on" : "n/a");
}
static void disarm(void)
{
	if (!armed)
		return;
	unwrap_pm_ops();
	unregister_kretprobe(&krp_prep);
	unregister_kprobe(&kp_suspend);
	unregister_kprobe(&kp_resume);
	armed = false;
}

static int mod_cb(struct notifier_block *nb, unsigned long state, void *data)
{
	struct module *mod = data;
	if (strcmp(mod->name, "amdgpu"))
		return NOTIFY_DONE;
	if (state == MODULE_STATE_LIVE)
		arm(false);
	else if (state == MODULE_STATE_GOING)
		disarm();
	return NOTIFY_DONE;
}
static struct notifier_block nb = { .notifier_call = mod_cb };

static int __init mbp_dgpu_pm_init(void)
{
	register_module_notifier(&nb);
	arm(true); /* amdgpu already loaded: arms now; otherwise fails (symbol not found) and the notifier arms it */
	return 0;
}
static void __exit mbp_dgpu_pm_exit(void)
{
	unregister_module_notifier(&nb);
	disarm();
}
module_init(mbp_dgpu_pm_init);
module_exit(mbp_dgpu_pm_exit);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("MacBookPro13,3 PX Radeon runtime-PM / S3 fixes");
