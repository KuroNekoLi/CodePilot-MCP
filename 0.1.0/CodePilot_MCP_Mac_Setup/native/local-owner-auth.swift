import Foundation
import LocalAuthentication

@main
struct LocalOwnerAuthentication {
    static func main() async {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            print("{\"ok\":false,\"code\":\"TRUST_NATIVE_AUTH_UNAVAILABLE\"}")
            exit(2)
        }
        if CommandLine.arguments.dropFirst().first == "--probe" {
            print("{\"ok\":true,\"owner_presence_required\":true}")
            return
        }
        guard CommandLine.arguments.dropFirst().first == "--authenticate" else { exit(2) }
        do {
            let accepted = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Confirm changes to the trust and permission settings shown in the local CodePilot window."
            )
            print(accepted ? "{\"ok\":true}" : "{\"ok\":false,\"code\":\"TRUST_OWNER_AUTH_DENIED\"}")
            if !accepted { exit(3) }
        } catch {
            print("{\"ok\":false,\"code\":\"TRUST_OWNER_AUTH_DENIED\"}")
            exit(3)
        }
    }
}
