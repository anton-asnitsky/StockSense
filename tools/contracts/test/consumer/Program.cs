using System;
using System.Threading.Tasks;
using StockSense.WebBff;
using StockSense.WebBff.Models;

// Type-check the actual generated request and response without making an HTTP request.
internal static class Program
{
    private static Task<GlobalIdentityAuditPageResponse> ReadAudit(BrowserApiClient client)
        => client.Api.V1.Platform.IdentityAudit.GetAsync();

    public static int Main()
    {
        Func<BrowserApiClient, Task<GlobalIdentityAuditPageResponse>> read = ReadAudit;
        var response = new GlobalIdentityAuditPageResponse();
        if (response.GetFieldDeserializers().Count == 0 || read.Method.ReturnType != typeof(Task<GlobalIdentityAuditPageResponse>))
            throw new InvalidOperationException("Generated contract smoke failed");
        Console.WriteLine("Typed operation and model smoke passed");
        return 0;
    }
}
