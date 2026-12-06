// SPDX-License-Identifier: GPL-2.0
/*
 * mbp_gmux_igd: on 2016 15" MacBook Pros, when an external display is attached at power-on the
 * firmware boots on the Radeon and leaves the gmux panel mux (display + DDC/AUX) on the discrete GPU.
 * i915 then finds no eDP panel ("Cannot find any crtc or sizes") and the internal screen stays black.
 * Loaded before i915 (softdep), this switches the mux to the integrated GPU, like apple-gmux's
 * gmux_switchto(IGD). Indexed gmux only (version 4.x, ports 0x700..); apple-gmux claims the region later.
 */
#include <linux/module.h>
#include <linux/acpi.h>
#include <linux/delay.h>
#include <linux/io.h>
#include <linux/ioport.h>
#include <linux/pci.h>
#include <linux/dmi.h>

/*
 * Same power-on-with-monitor case: Apple EFI runs the Radeon GOP, not the Intel one, so nothing sets
 * DDI_A_4_LANES in DDI_BUF_CTL(A). i915 latches that bit at init and then limits the eDP port to 2 lanes,
 * which rejects the panel's only mode (2880x1800, "Rejected mode ... CLOCK_HIGH") -> mutter skips eDP-1.
 * Set the bit (port A owns all 4 lanes, DDI E is unused on these machines) while the buffer is disabled.
 */
#define DDI_BUF_CTL_A   0x64000
#define DDI_BUF_ENABLE  (1u << 31)
#define DDI_A_4_LANES   (1u << 4)
static bool ddi_a_4_lanes = true;
module_param(ddi_a_4_lanes, bool, 0444);
MODULE_PARM_DESC(ddi_a_4_lanes, "Set DDI_A_4_LANES on the iGPU if firmware left it clear (default on)");

static void fix_ddi_a_lanes(void)
{
	struct pci_dev *pdev;
	void __iomem *mmio;
	u16 cmd;
	u32 v;

	if (!ddi_a_4_lanes || !dmi_match(DMI_SYS_VENDOR, "Apple Inc."))
		return;
	pdev = pci_get_domain_bus_and_slot(0, 0, PCI_DEVFN(2, 0));
	if (!pdev)
		return;
	if (pdev->vendor != PCI_VENDOR_ID_INTEL || (pdev->class >> 16) != PCI_BASE_CLASS_DISPLAY)
		goto out;
	pci_read_config_word(pdev, PCI_COMMAND, &cmd);
	if (!(cmd & PCI_COMMAND_MEMORY) || pci_resource_len(pdev, 0) < 0x100000) {
		pr_info("mbp_gmux_igd: iGPU MMIO not decoded, not touching DDI A\n");
		goto out;
	}
	mmio = ioremap(pci_resource_start(pdev, 0), 0x100000);
	if (!mmio)
		goto out;
	v = readl(mmio + DDI_BUF_CTL_A);
	if (v == 0xffffffff || (v & DDI_BUF_ENABLE)) {
		pr_info("mbp_gmux_igd: DDI_BUF_CTL_A %08x (enabled/unreadable), left alone\n", v);
	} else if (!(v & DDI_A_4_LANES)) {
		writel(v | DDI_A_4_LANES, mmio + DDI_BUF_CTL_A);
		pr_info("mbp_gmux_igd: firmware left DDI A at 2 lanes (%08x), set DDI_A_4_LANES (now %08x)\n",
			v, readl(mmio + DDI_BUF_CTL_A));
	}
	iounmap(mmio);
out:
	pci_dev_put(pdev);
}

#define GMUX_PORT_SWITCH_DISPLAY 0x10
#define GMUX_PORT_SWITCH_DDC     0x28
#define GMUX_PORT_VALUE          0xc2
#define GMUX_PORT_READ           0xd0
#define GMUX_PORT_WRITE          0xd4

static bool enable = true;
module_param(enable, bool, 0444);
static bool dryrun;
module_param(dryrun, bool, 0444);
MODULE_PARM_DESC(dryrun, "Only read and log the mux state (ignores a busy region)");
static unsigned long iostart;

static int wait_ready(void)
{
	int i = 200; u8 g = inb(iostart + GMUX_PORT_WRITE);
	while (i && (g & 1)) { inb(iostart + GMUX_PORT_READ); g = inb(iostart + GMUX_PORT_WRITE); udelay(100); i--; }
	return !!i;
}
static int wait_complete(void)
{
	int i = 200; u8 g = inb(iostart + GMUX_PORT_WRITE);
	while (i && !(g & 1)) { g = inb(iostart + GMUX_PORT_WRITE); udelay(100); i--; }
	if (g & 1) inb(iostart + GMUX_PORT_READ);
	return !!i;
}
static u8 rd8(int port)
{
	wait_ready(); outb(port & 0xff, iostart + GMUX_PORT_READ); wait_complete();
	return inb(iostart + GMUX_PORT_VALUE);
}
static void wr8(int port, u8 v)
{
	outb(v, iostart + GMUX_PORT_VALUE); wait_ready(); outb(port & 0xff, iostart + GMUX_PORT_WRITE); wait_complete();
}

static acpi_status find_io(struct acpi_resource *res, void *ctx)
{
	if (res->type == ACPI_RESOURCE_TYPE_IO && !iostart && res->data.io.minimum)
		iostart = res->data.io.minimum;
	else if (res->type == ACPI_RESOURCE_TYPE_FIXED_IO && !iostart && res->data.fixed_io.address)
		iostart = res->data.fixed_io.address;
	return AE_OK;
}

static int __init mbp_gmux_igd_init(void)
{
	struct acpi_device *adev;
	struct resource *r;
	u8 disp, ddc;

	if (!enable)
		return 0;
	if (!dryrun)
		fix_ddi_a_lanes();
	adev = acpi_dev_get_first_match_dev("APP000B", NULL, -1);
	if (!adev) { pr_info("mbp_gmux_igd: no gmux\n"); return 0; }
	acpi_walk_resources(adev->handle, METHOD_NAME__CRS, find_io, NULL);
	acpi_dev_put(adev);
	if (!iostart) { pr_info("mbp_gmux_igd: no gmux I/O\n"); return 0; }
	/* indexed gmux reads 0xff at the classic version ports */
	if (inb(iostart + 4) != 0xff || inb(iostart + 5) != 0xff || inb(iostart + 6) != 0xff) {
		pr_info("mbp_gmux_igd: gmux at 0x%lx is not indexed, leaving it alone\n", iostart);
		return 0;
	}
	if (dryrun) {
		pr_info("mbp_gmux_igd: dryrun gmux 0x%lx display %02x ddc %02x\n", iostart,
			rd8(GMUX_PORT_SWITCH_DISPLAY), rd8(GMUX_PORT_SWITCH_DDC));
		return -EAGAIN;
	}
	r = request_region(iostart, 0xff, "mbp_gmux_igd");
	if (!r) { pr_info("mbp_gmux_igd: I/O 0x%lx busy (apple-gmux loaded?), skipping\n", iostart); return 0; }
	disp = rd8(GMUX_PORT_SWITCH_DISPLAY);
	ddc = rd8(GMUX_PORT_SWITCH_DDC);
	if ((disp & 1) || ddc != 1) {
		wr8(GMUX_PORT_SWITCH_DDC, 1);
		wr8(GMUX_PORT_SWITCH_DISPLAY, 2);
		pr_info("mbp_gmux_igd: panel mux was on dGPU (display %02x ddc %02x), switched to IGD (now %02x %02x)\n",
			disp, ddc, rd8(GMUX_PORT_SWITCH_DISPLAY), rd8(GMUX_PORT_SWITCH_DDC));
	} else {
		pr_info("mbp_gmux_igd: panel mux already on IGD (display %02x ddc %02x)\n", disp, ddc);
	}
	release_region(iostart, 0xff);
	return 0;
}
static void __exit mbp_gmux_igd_exit(void) { }
module_init(mbp_gmux_igd_init);
module_exit(mbp_gmux_igd_exit);
MODULE_LICENSE("GPL");
MODULE_DESCRIPTION("Prepare the MacBook Pro iGPU panel path (gmux mux, DDI A lanes) before i915 loads");
