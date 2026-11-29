import { Subject } from "rxjs";

export class Input {
	public handler: Subject<string> = new Subject<string>();
	constructor() { }
	wire(coords: string) {
		var self = this;
		var selector = '#' + coords;
		$(selector).on("click", function (k: JQuery.TriggeredEvent) {
			var elem: JQuery<HTMLElement> = $(k.currentTarget);
			var id = <string><any>$(elem).attr('id');
			self.handler.next(id);
		});
	}
}