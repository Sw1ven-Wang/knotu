using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// The gate holds the sole, non-inheritable handle once Attach returns. Closing
// it (including on a crash) terminates every process launched inside the job.
public static class WindowsGateJob
{
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32", SetLastError = true)]
    static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool DuplicateHandle(IntPtr source, SafeFileHandle handle, IntPtr target,
        out IntPtr copy, uint access, bool inherit, uint options);

    public static void Attach(Process gate)
    {
        using (var job = CreateJobObject(IntPtr.Zero, null))
        using (var self = Process.GetCurrentProcess()) {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            IntPtr copy;
            if (job.IsInvalid ||
                !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
                !AssignProcessToJobObject(job, gate.Handle) ||
                !DuplicateHandle(self.Handle, job, gate.Handle, out copy, 4, false, 0))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }
}
