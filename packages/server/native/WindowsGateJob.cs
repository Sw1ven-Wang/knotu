using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// The gate holds the sole, non-inheritable handle once Attach returns. Closing
// it (including on a crash) terminates every process launched inside the job.
public static class WindowsGateJob
{
    // An ASCII, line-delimited protocol shared with WindowsProcessInspector.
    public static void Main()
    {
        string line;
        while ((line = Console.ReadLine()) != null) {
            var fields = line.Split(' ');
            int pid;
            long request;
            if (fields.Length < 2 || fields.Length > 3 ||
                !long.TryParse(fields[0], out request) || !int.TryParse(fields[1], out pid) || pid <= 0)
                continue;
            string result;
            try { result = Query(pid, fields.Length == 3 ? fields[2] : ""); }
            catch (Exception) { result = "!"; }
            Console.WriteLine(fields[0] + " " + result);
        }
    }

    static string Query(int pid, string operation)
    {
        Process process;
        try { process = Process.GetProcessById(pid); }
        catch (ArgumentException) { return "-"; }
        using (process) {
            // Pin the native handle for operations that may signal this process.
            if (operation.Length > 0 && process.Handle == IntPtr.Zero) return "!";
            long ticks = process.StartTime.ToUniversalTime().Ticks;
            // Existing Win32_Process records have microsecond precision.
            string birth = (ticks - ticks % 10).ToString(CultureInfo.InvariantCulture);
            if (operation == "") return birth;
            if (operation == "gate") {
                Attach(process);
                return birth;
            }
            if (operation != "stop:" + birth) return "!";
            process.Kill();
            return process.WaitForExit(6000) ? "-" : "!";
        }
    }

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

    static void Attach(Process gate)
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
