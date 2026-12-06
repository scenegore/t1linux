// SPDX-License-Identifier: GPL-2.0
/*
 * mbp_baco: on the MacBookPro13,3 the Radeon (Polaris11) is fused PX/BACO-capable
 * (CC_BIF_BX_FUSESTRAP0.PX_CAPABLE=1), but Apple's VBIOS PowerPlay table lacks
 * PHM_PlatformCaps_BACO, so amdgpu reports "Runtime PM not available".
 * When enabled (mbp_baco.enable=1), this forces smu7_get_bamaco_support() to return
 * BACO_SUPPORT for the Apple Polaris11 (106b:0160) so amdgpu.runpm=1 can use BACO.
 */
#include <linux/module.h>
#include <linux/kprobes.h>
#include <linux/pci.h>

static bool enable;
module_param(enable, bool, 0444);
MODULE_PARM_DESC(enable, "Force BACO capability for the Apple Polaris11 dGPU");
static bool force_post = true;
module_param(force_post, bool, 0644);
MODULE_PARM_DESC(force_post, "Force amdgpu_device_need_post()=true so BACO/S3 resume re-POSTs via ATOM");

static bool px;
module_param(px, bool, 0644);
MODULE_PARM_DESC(px, "Make amdgpu treat the Radeon as PX (ATPX-style) so vga_switcheroo/apple-gmux cut its power at runtime suspend");

#define BACO_SUPPORT (1 << 0)

static int ret_handler(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	if (regs_return_value(regs) == 0) {
		regs_set_return_value(regs, BACO_SUPPORT);
		pr_info_ratelimited("mbp_baco: forced BACO_SUPPORT\n");
	}
	return 0;
}

static struct kretprobe krp = {
	.kp.symbol_name = "smu7_get_bamaco_support",
	.handler = ret_handler,
	.maxactive = 4,
};
static int post_handler(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	unsigned long r = regs_return_value(regs);
	if (READ_ONCE(force_post) && !(r & 0xff)) {
		regs_set_return_value(regs, 1);
		pr_info_ratelimited("mbp_baco: forced need_post=true (re-POST)\n");
	}
	return 0;
}

static struct kretprobe krp_post = {
	.kp.symbol_name = "amdgpu_device_need_post",
	.handler = post_handler,
	.maxactive = 4,
};
/* amdgpu_device_ip_early_init(): AMD_IS_PX is set iff has_atpx() && (is_atpx_hybrid() || has_atpx_dgpu_power_cntl()).
 * These two are only called there. With AMD_IS_PX and no hybrid, amdgpu registers its switcheroo client with
 * driver_power_control and installs vga_switcheroo_init_domain_pm_ops, whose power_state handler is apple-gmux. */
static int px_handler(struct kretprobe_instance *ri, struct pt_regs *regs)
{
	if (READ_ONCE(px) && !(regs_return_value(regs) & 0xff)) {
		regs_set_return_value(regs, 1);
		pr_info_ratelimited("mbp_baco: forced ATPX probe=true (PX via gmux)\n");
	}
	return 0;
}
static struct kretprobe krp_atpx = { .kp.symbol_name = "amdgpu_has_atpx", .handler = px_handler, .maxactive = 4 };
static struct kretprobe krp_pwr = { .kp.symbol_name = "amdgpu_has_atpx_dgpu_power_cntl", .handler = px_handler, .maxactive = 4 };
static struct kretprobe *krps[] = { &krp, &krp_post, &krp_atpx, &krp_pwr };
static bool registered;

static bool apple_polaris_present(void)
{
	struct pci_dev *p = NULL;
	while ((p = pci_get_device(0x1002, 0x67ef, p))) {
		if (p->subsystem_vendor == 0x106b) {
			pci_dev_put(p);
			return true;
		}
	}
	return false;
}

static void unregister_all(int n)
{
	while (n-- > 0)
		unregister_kretprobe(krps[n]);
}

static void try_register(void)
{
	int i, r;
	if (registered)
		return;
	for (i = 0; i < ARRAY_SIZE(krps); i++) {
		krps[i]->kp.addr = NULL; krps[i]->kp.flags = 0;
		r = register_kretprobe(krps[i]);
		if (r) {
			pr_err("mbp_baco: kretprobe %s failed: %d\n", krps[i]->kp.symbol_name, r);
			unregister_all(i);
			return;
		}
	}
	registered = true;
	pr_info("mbp_baco: kretprobes armed (bamaco, need_post, atpx x2; px=%d)\n", px);
}

static int mod_cb(struct notifier_block *nb, unsigned long state, void *data)
{
	struct module *mod = data;
	if (state == MODULE_STATE_COMING && !strcmp(mod->name, "amdgpu"))
		try_register();
	if (state == MODULE_STATE_GOING && !strcmp(mod->name, "amdgpu") && registered) {
		unregister_all(ARRAY_SIZE(krps));
		registered = false;
	}
	return NOTIFY_DONE;
}
static struct notifier_block nb = { .notifier_call = mod_cb };

static int __init mbp_baco_init(void)
{
	if (!enable) {
		pr_info("mbp_baco: disabled (mbp_baco.enable=1 to enable)\n");
		return 0;
	}
	if (!apple_polaris_present()) {
		pr_info("mbp_baco: Apple Polaris11 not found\n");
		return 0;
	}
	register_module_notifier(&nb);
	/* amdgpu already loaded (module reloaded at runtime): arm now */
	if (register_kretprobe(&krp) == 0) {
		unregister_kretprobe(&krp);
		try_register();
	}
	return 0;
}

static void __exit mbp_baco_exit(void)
{
	if (enable && apple_polaris_present())
		unregister_module_notifier(&nb);
	if (registered)
		unregister_all(ARRAY_SIZE(krps));
}

module_init(mbp_baco_init);
module_exit(mbp_baco_exit);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Force BACO capability for MacBookPro13,3 Radeon");
