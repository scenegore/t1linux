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
 */
#include <linux/module.h>
#include <linux/kprobes.h>
#include <linux/pci.h>
#include <linux/pm_runtime.h>
#include <drm/drm_device.h>

static bool fix_open = true;
module_param(fix_open, bool, 0644);
MODULE_PARM_DESC(fix_open, "Keep switch_power_state=ON during PX runtime suspend/resume (no -EINVAL opens)");
static bool s3_dc = true;
module_param(s3_dc, bool, 0644);
MODULE_PARM_DESC(s3_dc, "Direct-complete a runtime-suspended Radeon across system sleep");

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
	armed = true;
	pr_info("mbp_dgpu_pm: armed (fix_open=%d s3_dc=%d)\n", fix_open, s3_dc);
}
static void disarm(void)
{
	if (!armed)
		return;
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
