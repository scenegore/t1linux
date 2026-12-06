// SPDX-License-Identifier: GPL-2.0
/*
 * mbp_tbpwr: evaluate Apple Thunderbolt ACPI power methods (test helper).
 *   echo '\_SB.PCI0.PEG1.UPSB.DSB0.NHI0.RTPC 0' > /sys/module/mbp_tbpwr/parameters/eval
 *   echo '\_SB.PCI0.PEG1.RTBT' > .../eval      (no arg: read/evaluate)
 * Result is logged to dmesg and readable from .../parameters/last.
 */
#include <linux/module.h>
#include <linux/acpi.h>
#include <linux/pci.h>
#include <linux/device.h>
#include <linux/pm_runtime.h>

static char last[256];
module_param_string(last, last, sizeof(last), 0444);

/* up to 5 integer args; integer, package-of-integers or no result */
static int eval_set(const char *val, const struct kernel_param *kp)
{
	char path[128];
	unsigned long long a[5] = { 0 };
	union acpi_object obj[5];
	struct acpi_object_list args = { 0, obj };
	struct acpi_buffer out = { ACPI_ALLOCATE_BUFFER, NULL };
	union acpi_object *r;
	acpi_status st;
	int i, len, n = sscanf(val, "%127s %lli %lli %lli %lli %lli", path,
			       &a[0], &a[1], &a[2], &a[3], &a[4]);

	if (n < 1)
		return -EINVAL;
	for (i = 0; i < 5; i++) {
		obj[i].type = ACPI_TYPE_INTEGER;
		obj[i].integer.value = a[i];
	}
	args.count = n - 1;
	st = acpi_evaluate_object(NULL, path, n > 1 ? &args : NULL, &out);
	len = snprintf(last, sizeof(last), "%s(%d args) -> %s", path, n - 1,
		       acpi_format_exception(st));
	r = out.pointer;
	if (ACPI_SUCCESS(st) && r) {
		if (r->type == ACPI_TYPE_INTEGER) {
			snprintf(last + len, sizeof(last) - len, " 0x%llx", r->integer.value);
		} else if (r->type == ACPI_TYPE_PACKAGE) {
			for (i = 0; i < r->package.count && len < sizeof(last) - 20; i++) {
				union acpi_object *e = &r->package.elements[i];
				len += snprintf(last + len, sizeof(last) - len, " %s0x%llx",
						i ? "" : "pkg ",
						e->type == ACPI_TYPE_INTEGER ? e->integer.value : 0xdeadULL);
			}
		} else {
			snprintf(last + len, sizeof(last) - len, " type%u", r->type);
		}
	} else if (ACPI_SUCCESS(st)) {
		snprintf(last + len, sizeof(last) - len, " 0x0");
	}
	kfree(out.pointer);
	pr_info("mbp_tbpwr: %s\n", last);
	return ACPI_SUCCESS(st) ? 0 : -EIO;
}
static const struct kernel_param_ops eval_ops = { .set = eval_set };
module_param_cb(eval, &eval_ops, NULL, 0200);

/*
 * nohp: detach pciehp from a TB-internal downstream port (DSB2 -> xHCI).
 * macOS gets "PCIHotplugCapable"=0 for it via _DSM; Linux binds pciehp,
 * which fights the firmware's link-disable in _PS3 (endless remove/re-add).
 *   echo 0000:05:02.0 > /sys/module/mbp_tbpwr/parameters/nohp
 */
static int nohp_set(const char *val, const struct kernel_param *kp)
{
	unsigned int dom, bus, sl, fn;
	struct pci_dev *p;

	if (sscanf(val, "%x:%x:%x.%x", &dom, &bus, &sl, &fn) != 4)
		return -EINVAL;
	p = pci_get_domain_bus_and_slot(dom, bus, PCI_DEVFN(sl, fn));
	if (!p)
		return -ENODEV;
	if (!pci_is_bridge(p) || !p->is_pciehp) {
		pci_dev_put(p);
		return -EINVAL;
	}
	pm_runtime_get_sync(&p->dev);
	device_release_driver(&p->dev);
	p->is_hotplug_bridge = 0;
	p->is_pciehp = 0;
	if (device_attach(&p->dev) < 0)
		pci_warn(p, "mbp_tbpwr: reattach failed\n");
	pm_runtime_put(&p->dev);
	pci_info(p, "mbp_tbpwr: pciehp detached (driver %s)\n",
		 p->dev.driver ? p->dev.driver->name : "none");
	pci_dev_put(p);
	return 0;
}
static const struct kernel_param_ops nohp_ops = { .set = nohp_set };
module_param_cb(nohp, &nohp_ops, NULL, 0200);

MODULE_DESCRIPTION("Apple Thunderbolt ACPI power method helper");
MODULE_LICENSE("GPL");
