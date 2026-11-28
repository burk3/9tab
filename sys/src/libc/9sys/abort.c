#include <u.h>
#include <libc.h>
/* a nil load does not fault on wasm: trap (unreachable) instead */
_Noreturn void
abort(void)
{
	__builtin_trap();
}
