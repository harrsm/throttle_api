# Design Choices
Because this project will require additional features/future changes, my design goal was simplicity and maintainability while adhering to the stated requirements. There are a lot of things that could be improved-- such as a more robust rate limiter algorithm, performance scaling, and authentication-- but with the limited requirements and as a standalone project the existing implementation is perfectly acceptable.

## Language Choice
With that goal in mind, I chose `Typescript`, `Node.js`, and the `Express.js` framework. While not efficient as a compiled language, `Node.js` this choice is less complex and still meets the <10ms response time requirement. If future requirements would likely include more costly algorithms or need an even shorter response time, I would have sacrificed some maintainability in favor of performance and chosen a low-level language like `Java`.

## Rate Limiter Algorithm Design
Because the configuration has a changeable window I utilized a fixed window instead of designs like sliding window or token bucket. My design simplifies the yes/no check and availability logic to only ~10 lines of code inside the handler for `/ratelimit`. In the same spirit, the data storage for that logic is stored in the global `CONFIG` variable instead of something more extensible like an external cache or database. 

## Configure
As the requirements for `/configure` does not include `client_id` or `resource` parameters, I deliberately chose a universal rate that all client/resource pairs use. I did include permanent storage for the changes as a `throttle.conf` file in the local directory. Adequate for this project, but in a real environment this would likely be stored elsewhere according to the company's design policies for microservice config files.

## Limitations and Tradeoffs
This project assumes that incoming `client_id` and `resource` parameters are 
 - Not knowable at runtime for business reasons
 - Already validated by the service calling this API
 - Reasonably finite
and that as an internal API, we can safely expect no malicious API calls using a lack of checks on either parameter to exploit memory size issues. 

As this is an internal API, is no API authentication implemented either. As a standalone project the best would be a local .env file containing the correct credentials, but that does not account things like key rotation or external access control. The best solution would have to be tailored to the specific runtime environment (i.e. use Secrets Manager if using AWS).

This project meets the current <10ms response time for 1000+ calls per second, but does not scale well beyond that because it is a single-threaded process. Using multiple threads for handling the rate limiter algorithm would have marginal improvements, but I think the bottleneck would inevitably be the single HTTP server process. But, splitting that into multiple processes would require implementing a API gateway. At that point, using the existing rate limiting features of AWS, Azure, Kubernetes, etc. would be a far better solution.